use crate::{Failure, PlaybackDevice};
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

pub const SAMPLE_RATE: usize = 24_000;
pub const FRAME_SAMPLES: usize = SAMPLE_RATE * 80 / 1000;

pub struct AudioFrame {
    pub first_sample: u64,
    pub pcm: Vec<u8>,
    pub level: f32,
}

pub struct Capture {
    pub frames: mpsc::Receiver<AudioFrame>,
    pub ready: oneshot::Receiver<()>,
    pub stop: CancellationToken,
    pub status: mpsc::UnboundedReceiver<bool>,
    pub worker: std::thread::JoinHandle<Result<(), Failure>>,
}

pub fn list_playback_devices() -> Result<Vec<PlaybackDevice>, Failure> {
    platform::devices()
}

pub fn open(device: String) -> Result<Capture, Failure> {
    platform::open(device)
}

pub fn whatsapp_bounds() -> Option<[i32; 4]> {
    #[cfg(windows)]
    {
        crate::whatsapp::bounds()
    }
    #[cfg(not(windows))]
    {
        None
    }
}

#[cfg(any(windows, target_os = "macos", test))]
struct RateConverter {
    rate: usize,
    remaining: usize,
    sum: i64,
}

#[cfg(any(windows, target_os = "macos", test))]
impl RateConverter {
    fn new(rate: usize) -> Self {
        Self {
            rate,
            remaining: rate,
            sum: 0,
        }
    }

    fn push(&mut self, sample: i16, output: &mut Vec<u8>) {
        let mut weight = SAMPLE_RATE;
        while weight > 0 {
            let used = weight.min(self.remaining);
            self.sum += i64::from(sample) * used as i64;
            self.remaining -= used;
            weight -= used;
            if self.remaining == 0 {
                output.extend_from_slice(&((self.sum / self.rate as i64) as i16).to_le_bytes());
                self.sum = 0;
                self.remaining = self.rate;
            }
        }
    }
}

#[cfg(target_os = "macos")]
#[path = "macos_capture.rs"]
mod platform;

#[cfg(any(windows, target_os = "macos", test))]
struct Framer {
    first_sample: u64,
    pending: Vec<u8>,
    output: mpsc::Sender<AudioFrame>,
}

#[cfg(any(windows, target_os = "macos", test))]
impl Framer {
    fn new(output: mpsc::Sender<AudioFrame>) -> Self {
        Self {
            first_sample: 0,
            pending: Vec::with_capacity(FRAME_SAMPLES * 2),
            output,
        }
    }

    fn position(&self) -> u64 {
        self.first_sample + (self.pending.len() / 2) as u64
    }

    fn push(&mut self, mut pcm: &[u8]) -> Result<(), Failure> {
        while !pcm.is_empty() {
            let count = pcm.len().min(FRAME_SAMPLES * 2 - self.pending.len());
            self.pending.extend_from_slice(&pcm[..count]);
            pcm = &pcm[count..];
            if self.pending.len() == FRAME_SAMPLES * 2 {
                self.flush()?;
            }
        }
        Ok(())
    }

    fn fill_silence(&mut self, until: u64) -> Result<(), Failure> {
        let silence = [0; FRAME_SAMPLES * 2];
        while self.position() < until {
            let count = (until - self.position()).min(FRAME_SAMPLES as u64);
            self.push(&silence[..count as usize * 2])?;
        }
        Ok(())
    }

    fn flush(&mut self) -> Result<(), Failure> {
        if self.pending.is_empty() {
            return Ok(());
        }
        let pcm = std::mem::replace(&mut self.pending, Vec::with_capacity(FRAME_SAMPLES * 2));
        let count = pcm.len() / 2;
        let sum = pcm
            .as_chunks::<2>()
            .0
            .iter()
            .map(|bytes| (f32::from(i16::from_le_bytes(*bytes)) / 32768.0).powi(2))
            .sum::<f32>();
        self.output
            .try_send(AudioFrame {
                first_sample: self.first_sample,
                pcm,
                level: (sum / count as f32).sqrt(),
            })
            .map_err(|_| Failure::Upload)?;
        self.first_sample += count as u64;
        Ok(())
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    use super::*;

    pub fn devices() -> Result<Vec<PlaybackDevice>, Failure> {
        Err(Failure::Unsupported)
    }

    pub fn open(_: String) -> Result<Capture, Failure> {
        Err(Failure::Unsupported)
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use crate::whatsapp;
    use std::{
        thread,
        time::{Duration, Instant},
    };
    use wasapi::{DeviceEnumerator, Direction, Role, SampleType, StreamMode, WaveFormat};
    use windows_sys::Win32::System::Performance::{
        QueryPerformanceCounter, QueryPerformanceFrequency,
    };

    struct ComApartment;

    impl ComApartment {
        fn enter() -> Result<Self, Failure> {
            wasapi::initialize_mta()
                .ok()
                .map_err(|_| Failure::Capture)?;
            Ok(Self)
        }
    }

    impl Drop for ComApartment {
        fn drop(&mut self) {
            // The guard is created before the WASAPI objects and drops after them.
            unsafe { wasapi::deinitialize() };
        }
    }

    pub fn devices() -> Result<Vec<PlaybackDevice>, Failure> {
        let _apartment = ComApartment::enter()?;
        let enumerator = DeviceEnumerator::new().map_err(|_| Failure::Capture)?;
        let default = enumerator
            .get_default_device_for_role(Direction::Render, Role::Communications)
            .or_else(|_| enumerator.get_default_device(Direction::Render))
            .and_then(|device| device.get_id())
            .ok();
        let devices = enumerator
            .get_device_collection(Direction::Render)
            .map_err(|_| Failure::Capture)?;
        let mut sources = (&devices)
            .into_iter()
            .map(|device| {
                let device = device.map_err(|_| Failure::Capture)?;
                let id = device.get_id().map_err(|_| Failure::Capture)?;
                let name = device
                    .get_friendlyname()
                    .unwrap_or_else(|_| "播放设备".into());
                Ok(PlaybackDevice {
                    is_default: default.as_ref() == Some(&id),
                    id,
                    name,
                })
            })
            .collect::<Result<Vec<_>, Failure>>()?;
        if whatsapp::supported() {
            let is_default = whatsapp::discover(&enumerator).is_some();
            if is_default {
                for source in &mut sources {
                    source.is_default = false;
                }
            }
            sources.insert(
                0,
                PlaybackDevice {
                    id: "whatsapp".into(),
                    name: "WhatsApp 进程".into(),
                    is_default,
                },
            );
        }
        Ok(sources)
    }

    pub fn open(device: String) -> Result<Capture, Failure> {
        // At most two seconds of PCM can wait for the network.
        let (output, frames) = mpsc::channel(25);
        let (started, ready) = oneshot::channel();
        let stop = CancellationToken::new();
        let worker_stop = stop.clone();
        let (source_updates, status) = mpsc::unbounded_channel();
        let worker = thread::Builder::new()
            .name("wasapi-loopback".into())
            .spawn(move || {
                if device == "whatsapp" {
                    capture_process(output, started, worker_stop, source_updates)
                } else {
                    capture(&device, output, started, worker_stop)
                }
            })
            .map_err(|_| Failure::Capture)?;
        Ok(Capture {
            frames,
            ready,
            stop,
            worker,
            status,
        })
    }

    fn capture(
        device: &str,
        output: mpsc::Sender<AudioFrame>,
        started: oneshot::Sender<()>,
        stop: CancellationToken,
    ) -> Result<(), Failure> {
        let _apartment = ComApartment::enter()?;
        let device = DeviceEnumerator::new()
            .and_then(|enumerator| enumerator.get_device(device))
            .map_err(|_| Failure::Capture)?;
        if device.get_direction() != Direction::Render {
            return Err(Failure::Capture);
        }
        let mut client = device.get_iaudioclient().map_err(|_| Failure::Capture)?;
        // Windows' shared audio engine performs channel conversion and resampling.
        let format = WaveFormat::new(16, 16, SampleType::Int, SAMPLE_RATE, 1, None);
        client
            .initialize_client(
                &format,
                Direction::Capture,
                StreamMode::PollingShared {
                    autoconvert: true,
                    buffer_duration_hns: 1_000_000,
                },
                None,
            )
            .map_err(|_| Failure::Capture)?;
        let mut packet =
            vec![0; client.get_buffer_size().map_err(|_| Failure::Capture)? as usize * 2];
        let reader = client
            .get_audiocaptureclient()
            .map_err(|_| Failure::Capture)?;
        let clock = qpc_clock()?;
        let start = clock()?;
        let sample_at = |time: u64| time.saturating_sub(start) * SAMPLE_RATE as u64 / 10_000_000;

        client.start_stream().map_err(|_| Failure::Capture)?;
        let result = (|| {
            let mut framer = Framer::new(output);
            if started.send(()).is_err() {
                return Ok(());
            }
            loop {
                while reader
                    .get_next_packet_size()
                    .map_err(|_| Failure::Capture)?
                    .unwrap_or(0)
                    > 0
                {
                    let (count, info) = reader
                        .read_from_device(&mut packet)
                        .map_err(|_| Failure::Capture)?;
                    let count = count as usize;
                    if count == 0 {
                        break;
                    }
                    let position = framer.position();
                    let timestamp_sample = sample_at(info.timestamp);
                    // Small QPC rounding or callback jitter must not create gaps between packets.
                    let first = if info.flags.timestamp_error
                        || timestamp_sample.abs_diff(position) <= 48
                    {
                        position
                    } else {
                        timestamp_sample
                    };
                    framer.fill_silence(first)?;
                    let skipped = (framer.position() - first).min(count as u64) as usize;
                    framer.push(&packet[skipped * 2..count * 2])?;
                }
                if stop.is_cancelled() {
                    return framer.flush();
                }
                // Some render endpoints emit no packets when idle. Feed that silence with
                // 40 ms of headroom so queued real packets can be read before filling gaps.
                framer.fill_silence(sample_at(clock()?.saturating_sub(400_000)))?;
                thread::sleep(Duration::from_millis(5));
            }
        })();
        let stopped = client.stop_stream().map_err(|_| Failure::Capture);
        result.and(stopped)
    }
    fn qpc_clock() -> Result<impl Fn() -> Result<u64, Failure>, Failure> {
        let mut frequency = 0;
        if unsafe { QueryPerformanceFrequency(&mut frequency) } == 0 || frequency <= 0 {
            return Err(Failure::Capture);
        }
        Ok(move || {
            let mut ticks = 0;
            if unsafe { QueryPerformanceCounter(&mut ticks) } == 0 {
                return Err(Failure::Capture);
            }
            Ok((i128::from(ticks) * 10_000_000 / i128::from(frequency)) as u64)
        })
    }

    fn capture_process(
        output: mpsc::Sender<AudioFrame>,
        ready: oneshot::Sender<()>,
        stop: CancellationToken,
        status: mpsc::UnboundedSender<bool>,
    ) -> Result<(), Failure> {
        if !whatsapp::supported() {
            return Err(Failure::ApplicationCapture);
        }
        let _apartment = ComApartment::enter()?;
        let enumerator = DeviceEnumerator::new().map_err(|_| Failure::ApplicationCapture)?;
        let clock = qpc_clock()?;
        let started = clock()?;
        let sample_at = |time: u64| time.saturating_sub(started) * SAMPLE_RATE as u64 / 10_000_000;
        let mut ready = Some(ready);
        let mut framer = Framer::new(output);
        let mut previous_pid = None;
        let mut recovering = false;
        let mut since = Instant::now();

        while !stop.is_cancelled() {
            let target = whatsapp::discover(&enumerator).map(|(pid, _)| pid);
            if let Some(pid) = target {
                let initialized = init_process_client(pid);
                if let Ok(client) = initialized {
                    let event = client
                        .set_get_eventhandle()
                        .map_err(|_| Failure::ApplicationCapture)?;
                    let reader = client
                        .get_audiocaptureclient()
                        .map_err(|_| Failure::ApplicationCapture)?;
                    client
                        .start_stream()
                        .map_err(|_| Failure::ApplicationCapture)?;
                    if let Some(ready) = ready.take() {
                        if ready.send(()).is_err() {
                            return Ok(());
                        }
                    }
                    if recovering {
                        let _ = status.send(false);
                        recovering = false;
                    }
                    if previous_pid.is_none() {
                        since = Instant::now();
                    }
                    previous_pid = Some(pid);
                    let mut probe = Instant::now();
                    let established = Instant::now();
                    let mut packet = Vec::new();
                    let mut pcm = Vec::new();
                    let mut converter = RateConverter::new(44_100);
                    let streaming = (|| {
                        while !stop.is_cancelled() {
                            if probe.elapsed() >= Duration::from_secs(1) {
                                if !whatsapp::is_whatsapp(pid)
                                    || whatsapp::discover(&enumerator)
                                        .is_none_or(|(owner, _)| owner != pid)
                                {
                                    return Ok(());
                                }
                                probe = Instant::now();
                            }
                            while let Some(count) = reader
                                .get_next_packet_size()
                                .map_err(|_| Failure::ApplicationCapture)?
                            {
                                if count == 0 {
                                    break;
                                }
                                if count > 44_100 {
                                    return Err(Failure::ApplicationCapture);
                                }
                                packet.resize(count as usize * 4, 0);
                                let (count, info) = reader
                                    .read_from_device(&mut packet)
                                    .map_err(|_| Failure::ApplicationCapture)?;
                                if count == 0 {
                                    break;
                                }
                                pcm.clear();
                                for stereo in packet[..count as usize * 4].as_chunks::<4>().0 {
                                    let left =
                                        i32::from(i16::from_le_bytes([stereo[0], stereo[1]]));
                                    let right =
                                        i32::from(i16::from_le_bytes([stereo[2], stereo[3]]));
                                    converter.push(((left + right) / 2) as i16, &mut pcm);
                                }
                                let position = framer.position();
                                let timestamp = sample_at(info.timestamp);
                                let first = if info.flags.timestamp_error
                                    || info.timestamp == 0
                                    || timestamp.abs_diff(position) <= 48
                                {
                                    position
                                } else {
                                    timestamp
                                };
                                framer.fill_silence(first)?;
                                let skipped = (framer.position() - first)
                                    .min((pcm.len() / 2) as u64)
                                    as usize;
                                framer.push(&pcm[skipped * 2..])?;
                            }
                            framer.fill_silence(sample_at(clock()?.saturating_sub(400_000)))?;
                            let _ = event.wait_for_event(10);
                        }
                        Ok(())
                    })();
                    let _ = client.stop_stream();
                    if matches!(streaming, Err(Failure::Upload)) {
                        return streaming;
                    }
                    if established.elapsed() >= Duration::from_secs(1) {
                        since = Instant::now();
                    }
                } else if previous_pid.is_none() {
                    return Err(Failure::ApplicationCapture);
                }
            } else if previous_pid.is_none() {
                return Err(Failure::ApplicationCapture);
            }
            if stop.is_cancelled() {
                break;
            }
            if !recovering {
                let _ = status.send(true);
                recovering = true;
            }
            if since.elapsed() >= Duration::from_secs(12) {
                return Err(Failure::ApplicationCapture);
            }
            framer.fill_silence(sample_at(clock()?.saturating_sub(400_000)))?;
            thread::sleep(Duration::from_millis(250));
        }
        framer.flush()
    }

    fn init_process_client(pid: u32) -> Result<wasapi::AudioClient, Failure> {
        let mut client = wasapi::AudioClient::new_application_loopback_client(pid, true)
            .map_err(|_| Failure::ApplicationCapture)?;
        // Microsoft's process loopback sample uses 44.1 kHz stereo PCM. The
        // process client has no usable mix-format or buffer-size query.
        let format = WaveFormat::new(16, 16, SampleType::Int, 44_100, 2, None);
        client
            .initialize_client(
                &format,
                Direction::Capture,
                StreamMode::EventsShared {
                    autoconvert: true,
                    buffer_duration_hns: 200_000,
                },
                None,
            )
            .map_err(|_| Failure::ApplicationCapture)?;
        Ok(client)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rate_conversion_preserves_voice_band_level_and_sample_clock() {
        for rate in [44_100, 48_000] {
            for hz in [1_000, 3_400] {
                let mut converter = RateConverter::new(rate);
                let mut pcm = Vec::new();
                let mut energy = 0.0;
                for i in 0..rate * 3 {
                    let phase = std::f64::consts::TAU * hz as f64 * i as f64 / rate as f64;
                    let amplitude = (phase.sin() * 12000.0) as i16;
                    energy += f64::from(amplitude).powi(2);
                    converter.push(amplitude, &mut pcm);
                }
                assert_eq!(pcm.len(), 3 * SAMPLE_RATE * 2);
                let converted = pcm
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|bytes| f64::from(i16::from_le_bytes(*bytes)).powi(2))
                    .sum::<f64>();
                let relative_db =
                    10.0 * (converted * rate as f64 / (energy * SAMPLE_RATE as f64)).log10();
                println!("input_hz={rate} tone_hz={hz} gain_db={relative_db:.3}");
                assert!(relative_db.abs() < 0.6);
            }
        }
    }

    #[test]
    fn keeps_pcm_order_and_the_partial_tail() {
        let (tx, mut rx) = mpsc::channel(4);
        let mut framer = Framer::new(tx);
        let bytes: Vec<u8> = (1..=2000i16).flat_map(i16::to_le_bytes).collect();
        framer.push(&bytes[..178]).unwrap();
        framer.push(&bytes[178..]).unwrap();
        framer.flush().unwrap();
        let full = rx.try_recv().unwrap();
        let tail = rx.try_recv().unwrap();
        assert_eq!(full.first_sample, 0);
        assert_eq!(full.pcm.len(), 3840);
        assert_eq!(tail.first_sample, 1920);
        assert_eq!(tail.pcm.len(), 160);
        assert_eq!([full.pcm, tail.pcm].concat(), bytes);
    }

    #[test]
    fn fills_only_the_missing_samples() {
        let (tx, mut rx) = mpsc::channel(4);
        let mut framer = Framer::new(tx);
        framer.push(&[1, 2]).unwrap();
        framer.fill_silence(3).unwrap();
        framer.push(&[3, 4]).unwrap();
        framer.flush().unwrap();
        assert_eq!(rx.try_recv().unwrap().pcm, [1, 2, 0, 0, 0, 0, 3, 4]);
    }
}
