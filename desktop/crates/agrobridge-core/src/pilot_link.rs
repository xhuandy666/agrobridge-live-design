use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::{sync::mpsc, task::JoinHandle, time::timeout};
use tokio_tungstenite::tungstenite::Message;

use crate::Failure;
use crate::realtime::{ServerEvent, Socket, receive};

// Allow a slow but live connection to drain. A missing or normal RTT keeps
// the original 2 second deadline. Hard outages still have a finite bound.
fn write_budget(rtt_ms: u64) -> Duration {
    Duration::from_millis(
        rtt_ms
            .saturating_mul(2)
            .saturating_add(500)
            .clamp(2000, 5000),
    )
}

async fn write_message<S: futures_util::Sink<Message> + Unpin>(
    writer: &mut S,
    message: Message,
    rtt_ms: u64,
) -> Result<(), Failure> {
    timeout(write_budget(rtt_ms), writer.send(message))
        .await
        .map_err(|_| Failure::WriteTimeout)?
        .map_err(|_| Failure::Network)
}

pub(crate) enum Command {
    Audio(Vec<u8>),
    Commit(u64),
    Control(Value),
}

pub(crate) enum LinkEvent {
    Provider(ServerEvent),
    AudioWritten(u64),
    CommitWritten { sequence: u64, written: Instant },
    Rtt(u64),
    Failed(Failure),
}

pub(crate) struct Link {
    pub model: String,
    pub opened_at: Instant,
    pub events: mpsc::Receiver<LinkEvent>,
    outgoing: mpsc::Sender<Command>,
    worker: JoinHandle<()>,
}

impl Link {
    pub fn new(socket: Socket, model: String) -> Self {
        // A short writer queue keeps audio backpressure away from both response
        // handling and the capture thread, and bounds what can be pending on the wire.
        let (outgoing, mut requests) = mpsc::channel::<Command>(2);
        let (incoming, events) = mpsc::channel(96);
        let (mut writer, mut reader) = socket.split();
        let clock = Instant::now();
        let worker = tokio::spawn(async move {
            let last_rtt = AtomicU64::new(0);
            let read = async {
                loop {
                    let message = reader.next().await;
                    if let Some(Ok(Message::Pong(payload))) = &message
                        && let Ok(bytes) = <[u8; 8]>::try_from(payload.as_ref())
                    {
                        let started = Duration::from_micros(u64::from_be_bytes(bytes));
                        if let Some(elapsed) = clock.elapsed().checked_sub(started)
                            && elapsed <= Duration::from_secs(10)
                        {
                            last_rtt.store(elapsed.as_millis() as u64, Ordering::Relaxed);
                            incoming
                                .send(LinkEvent::Rtt(elapsed.as_millis() as u64))
                                .await
                                .map_err(|_| Failure::WindowClosed)?;
                        }
                        continue;
                    }
                    let event = receive(message)?;
                    incoming
                        .send(LinkEvent::Provider(event))
                        .await
                        .map_err(|_| Failure::WindowClosed)?;
                }
            };
            let write = async {
                let mut probes = tokio::time::interval(Duration::from_secs(5));
                probes.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    let (message, samples, commit) = tokio::select! {
                        request = requests.recv() => match request {
                            Some(Command::Audio(pcm)) => {
                                let samples = (pcm.len() / 2) as u64;
                                let value = json!({"type": "input_audio_buffer.append", "audio": STANDARD.encode(pcm)});
                                (Message::Text(value.to_string().into()), samples, None)
                            }
                            Some(Command::Commit(sequence)) => {
                                let value = json!({"type": "input_audio_buffer.commit"});
                                (Message::Text(value.to_string().into()), 0, Some(sequence))
                            }
                            Some(Command::Control(value)) => (Message::Text(value.to_string().into()), 0, None),
                            None => return Ok::<_, Failure>(()),
                        },
                        _ = probes.tick() => {
                            let micros = clock.elapsed().as_micros() as u64;
                            (Message::Ping(micros.to_be_bytes().to_vec().into()), 0, None)
                        }
                    };
                    write_message(&mut writer, message, last_rtt.load(Ordering::Relaxed)).await?;
                    if let Some(sequence) = commit {
                        incoming
                            .send(LinkEvent::CommitWritten {
                                sequence,
                                written: Instant::now(),
                            })
                            .await
                            .map_err(|_| Failure::WindowClosed)?;
                    }
                    if samples > 0 {
                        incoming
                            .send(LinkEvent::AudioWritten(samples))
                            .await
                            .map_err(|_| Failure::WindowClosed)?;
                    }
                }
            };
            let result = tokio::select! { result = read => result, result = write => result };
            if let Err(error) = result {
                let _ = incoming.send(LinkEvent::Failed(error)).await;
            }
        });
        Self {
            model,
            opened_at: Instant::now(),
            events,
            outgoing,
            worker,
        }
    }

    pub fn enqueue(&self, command: Command) -> Result<bool, Failure> {
        match self.outgoing.try_send(command) {
            Ok(()) => Ok(true),
            Err(mpsc::error::TrySendError::Full(_)) => Ok(false),
            Err(mpsc::error::TrySendError::Closed(_)) => Err(Failure::Network),
        }
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deadlines_preserve_fast_disconnect_and_bound_high_rtt() {
        assert_eq!(write_budget(0), Duration::from_secs(2));
        assert_eq!(write_budget(350), Duration::from_secs(2));
        assert_eq!(write_budget(1500), Duration::from_millis(3500));
        assert_eq!(write_budget(u64::MAX), Duration::from_secs(5));
    }

    #[tokio::test]
    async fn slow_write_recovers_only_with_prior_evidence_of_high_rtt() {
        async fn delayed_write(rtt: u64) -> Result<(), Failure> {
            let sink = futures_util::sink::unfold((), |(), _: Message| async {
                tokio::time::sleep(Duration::from_millis(2300)).await;
                Ok::<_, ()>(())
            });
            tokio::pin!(sink);
            write_message(&mut sink, Message::Ping(Default::default()), rtt).await
        }
        let (normal, slow) = tokio::join!(delayed_write(300), delayed_write(1600));
        assert!(matches!(normal, Err(Failure::WriteTimeout)));
        assert!(slow.is_ok());
    }
}
