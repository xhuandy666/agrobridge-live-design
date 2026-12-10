use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc as channel;
use std::thread;
use std::time::{Duration, Instant};

use screencapturekit::prelude::*;

use super::*;

const BUNDLE: &str = "net.whatsapp.WhatsApp";
const CAPTURE_RATE: usize = 48_000;

pub fn devices() -> Result<Vec<PlaybackDevice>, Failure> {
    Ok(vec![PlaybackDevice {
        id: "whatsapp".into(),
        name: "WhatsApp 应用声音".into(),
        is_default: true,
    }])
}

pub fn open(device: String) -> Result<Capture, Failure> {
    if device != "whatsapp" {
        return Err(Failure::ApplicationCapture);
    }
    let (output, frames) = mpsc::channel(25);
    let (started, ready) = oneshot::channel();
    let (source_updates, status) = mpsc::unbounded_channel();
    let stop = CancellationToken::new();
    let worker_stop = stop.clone();
    let worker = thread::Builder::new()
        .name("whatsapp-macos-audio".into())
        .spawn(move || capture(output, started, worker_stop, source_updates))
        .map_err(|_| Failure::ApplicationCapture)?;
    Ok(Capture {
        frames,
        ready,
        stop,
        worker,
        status,
    })
}

struct AudioOutput {
    sender: channel::SyncSender<Vec<u8>>,
    failed: Arc<AtomicBool>,
}

impl SCStreamOutputTrait for AudioOutput {
    fn did_output_sample_buffer(&self, sample: CMSampleBuffer, kind: SCStreamOutputType) {
        if !matches!(kind, SCStreamOutputType::Audio) {
            return;
        }
        let Some(buffers) = sample.audio_buffer_list() else {
            return;
        };
        for buffer in &buffers {
            if buffer.number_channels() != 1 {
                self.failed.store(true, Ordering::Release);
                break;
            }
            if !buffer.data().is_empty() && self.sender.try_send(buffer.data().to_vec()).is_err() {
                self.failed.store(true, Ordering::Release);
            }
        }
    }
}

struct StreamState(Arc<AtomicBool>);
impl SCStreamDelegateTrait for StreamState {
    fn did_stop_with_error(&self, _: SCError) {
        self.0.store(true, Ordering::Release);
    }
}

fn capture(
    output: mpsc::Sender<AudioFrame>,
    started: oneshot::Sender<()>,
    stop: CancellationToken,
    status: mpsc::UnboundedSender<bool>,
) -> Result<(), Failure> {
    let mut ready = Some(started);
    let mut framer = Framer::new(output);
    let start = Instant::now();
    while !stop.is_cancelled() {
        let content = SCShareableContent::get().map_err(|_| Failure::MacCapture)?;
        let apps = content.applications();
        let displays = content.displays();
        let app = apps
            .iter()
            .find(|app| app.bundle_identifier() == BUNDLE)
            .ok_or(Failure::MacCapture)?;
        let display = displays.first().ok_or(Failure::MacCapture)?;
        let pid = app.process_id();
        let filter = SCContentFilter::create()
            .with_display(display)
            .with_including_applications(&[app], &[])
            .build();
        let config = SCStreamConfiguration::new()
            .with_captures_audio(true)
            .with_width(32)
            .with_height(32)
            .with_sample_rate(CAPTURE_RATE as i32)
            .with_channel_count(1)
            .with_excludes_current_process_audio(true);
        let failed = Arc::new(AtomicBool::new(false));
        let mut stream =
            SCStream::new_with_delegate(&filter, &config, StreamState(Arc::clone(&failed)));
        let (sender, receiver) = channel::sync_channel(32);
        stream
            .add_output_handler(
                AudioOutput {
                    sender,
                    failed: Arc::clone(&failed),
                },
                SCStreamOutputType::Audio,
            )
            .ok_or(Failure::MacCapture)?;
        stream.start_capture().map_err(|_| Failure::MacCapture)?;
        if let Some(ready) = ready.take() {
            if ready.send(()).is_err() {
                let _ = stream.stop_capture();
                return Ok(());
            }
        } else {
            let _ = status.send(false);
        }
        let mut converter = RateConverter::new(CAPTURE_RATE);
        let mut probe = Instant::now();
        let mut last_input = Instant::now();
        let result = (|| {
            while !stop.is_cancelled() && !failed.load(Ordering::Acquire) {
                if probe.elapsed() >= Duration::from_secs(2) {
                    probe = Instant::now();
                    let current = SCShareableContent::get().map_err(|_| Failure::MacCapture)?;
                    if !current
                        .applications()
                        .iter()
                        .any(|app| app.process_id() == pid && app.bundle_identifier() == BUNDLE)
                    {
                        break;
                    }
                }
                match receiver.recv_timeout(Duration::from_millis(20)) {
                    Ok(packet) => {
                        last_input = Instant::now();
                        let mut pcm = Vec::with_capacity(packet.len() / 4);
                        for bytes in packet.as_chunks::<4>().0 {
                            let sample = f32::from_ne_bytes(*bytes);
                            converter.push((sample.clamp(-1.0, 1.0) * 32767.0) as i16, &mut pcm);
                        }
                        framer.push(&pcm)?;
                    }
                    Err(channel::RecvTimeoutError::Timeout) => {
                        if last_input.elapsed() > Duration::from_millis(100) {
                            let elapsed =
                                start.elapsed().saturating_sub(Duration::from_millis(120));
                            framer.fill_silence(
                                (elapsed.as_micros() * SAMPLE_RATE as u128 / 1_000_000) as u64,
                            )?;
                        }
                    }
                    Err(channel::RecvTimeoutError::Disconnected) => break,
                }
            }
            Ok(())
        })();
        let _ = stream.stop_capture();
        result?;
        if stop.is_cancelled() {
            break;
        }
        let _ = status.send(true);
        let deadline = Instant::now() + Duration::from_secs(12);
        loop {
            let elapsed = start.elapsed().saturating_sub(Duration::from_millis(120));
            framer.fill_silence((elapsed.as_micros() * SAMPLE_RATE as u128 / 1_000_000) as u64)?;
            if stop.is_cancelled() {
                return framer.flush();
            }
            if Instant::now() >= deadline {
                return Err(Failure::MacCapture);
            }
            thread::sleep(Duration::from_millis(250));
            if SCShareableContent::get().ok().is_some_and(|content| {
                content
                    .applications()
                    .iter()
                    .any(|app| app.bundle_identifier() == BUNDLE && app.process_id() != pid)
            }) {
                break;
            }
        }
    }
    framer.flush()
}
