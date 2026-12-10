use std::time::{Duration, Instant};

use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::{sync::mpsc, task::JoinHandle, time::timeout};
use tokio_tungstenite::tungstenite::Message;

use crate::Failure;
use crate::realtime::{ServerEvent, Socket, receive};

const WIRE_TIMEOUT: Duration = Duration::from_secs(2);

pub(crate) enum Command {
    Audio(Vec<u8>),
    Control(Value),
}

pub(crate) enum LinkEvent {
    Provider(ServerEvent),
    AudioWritten(u64),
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
                    let (message, samples) = tokio::select! {
                        request = requests.recv() => match request {
                            Some(Command::Audio(pcm)) => {
                                let samples = (pcm.len() / 2) as u64;
                                let value = json!({"type": "input_audio_buffer.append", "audio": STANDARD.encode(pcm)});
                                (Message::Text(value.to_string().into()), samples)
                            }
                            Some(Command::Control(value)) => (Message::Text(value.to_string().into()), 0),
                            None => return Ok::<_, Failure>(()),
                        },
                        _ = probes.tick() => {
                            let micros = clock.elapsed().as_micros() as u64;
                            (Message::Ping(micros.to_be_bytes().to_vec().into()), 0)
                        }
                    };
                    timeout(WIRE_TIMEOUT, writer.send(message))
                        .await
                        .map_err(|_| Failure::Network)?
                        .map_err(|_| Failure::Network)?;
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
