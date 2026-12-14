use std::cell::{Cell, RefCell};
use std::fs::{File, OpenOptions};
use std::io::{self, BufReader, BufWriter, Read, Seek, Write};
use std::path::Path;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::capture::{AudioFrame, FRAME_SAMPLES, SAMPLE_RATE};
use crate::inquiry::{REQUEST_TEMPLATE, TRANSCRIPTION};
use crate::segment::{SegmentUpdate, Segmenter};
use crate::{
    Accent, BUILTIN_VERSION, ConnectionSettings, DEFAULT_MODEL, Event, Failure, PilotSettings,
    pilot::stream_pilot, prepare_vocabulary, realtime::connect,
};

fn input(pcm_path: &Path) -> Result<Vec<u8>, String> {
    let pcm = std::fs::read(pcm_path).map_err(|e| e.to_string())?;
    if pcm.is_empty() || pcm.len() % 2 != 0 {
        return Err("Expected nonempty 24 kHz mono signed 16-bit little-endian PCM".into());
    }
    Ok(pcm)
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// Offline cut trace for deterministic tests, including empty and partial tails.
pub fn segments(pcm_path: &Path) -> Result<(), String> {
    let pcm = input(pcm_path)?;
    let mut segmenter = Segmenter::default();
    let mut segments = Vec::new();
    let mut sent = 0;
    let mut start = 0;
    let mut overlap = 0;
    let mut record = |updates: Vec<SegmentUpdate>| {
        for update in updates {
            match update {
                SegmentUpdate::Audio { head, pcm } => {
                    start = head.start;
                    overlap = head.overlap;
                    sent += pcm.len() / 2;
                }
                SegmentUpdate::End { sequence, sample } => {
                    segments.push(json!({
                        "sequence": sequence, "startSample": start, "endSample": sample,
                        "overlapSamples": overlap, "sentSamples": sent
                    }));
                    sent = 0;
                }
            }
        }
    };
    for bytes in pcm.chunks(2 * FRAME_SAMPLES) {
        record(segmenter.push(AudioFrame {
            first_sample: segmenter.cursor(),
            pcm: bytes.to_vec(),
            level: 0.0,
        }));
    }
    record(segmenter.finish());
    println!(
        "{}",
        json!({"audioSha256":sha256(&pcm), "samples":pcm.len()/2, "segments":segments})
    );
    Ok(())
}

/// Runs a file through the production cloud or local segmenter at capture speed.
pub async fn run(pcm_path: &Path, out: &Path, gateway: Option<String>) -> Result<(), String> {
    // Keep long recordings out of the reported working set. Verify the
    // input before connecting, then read one bounded frame at a time.
    let mut pcm =
        BufReader::with_capacity(64 * 1024, File::open(pcm_path).map_err(|e| e.to_string())?);
    let mut digest = Sha256::new();
    let length = io::copy(&mut pcm, &mut digest).map_err(|e| e.to_string())?;
    if length == 0 || length % 2 != 0 {
        return Err("Expected nonempty mono s16le audio".into());
    }
    let hash = format!("{:x}", digest.finalize());
    pcm.rewind().map_err(|e| e.to_string())?;
    let duration = Duration::from_secs_f64((length / 2) as f64 / SAMPLE_RATE as f64);
    let local = match std::env::var("AGROBRIDGE_REPLAY_MODE").as_deref() {
        Ok("pilot") | Err(_) => true,
        Ok("cloud") => false,
        _ => return Err("Choose pilot or cloud".into()),
    };
    let accent = match std::env::var("AGROBRIDGE_REPLAY_ACCENT").as_deref() {
        Ok("general") => Accent::General,
        Ok("middleEast") => Accent::MiddleEast,
        Ok("pakistan") | Err(_) => Accent::Pakistan,
        _ => return Err("Choose general, middleEast or pakistan".into()),
    };
    let asr: Value = serde_json::from_str(TRANSCRIPTION).map_err(|e| e.to_string())?;
    let template: Value = serde_json::from_str(REQUEST_TEMPLATE).map_err(|e| e.to_string())?;
    let mut credential = String::new();
    io::stdin()
        .read_line(&mut credential)
        .map_err(|e| e.to_string())?;
    let credential_len = credential.trim_end().len();
    credential.truncate(credential_len);
    if credential.is_empty() {
        return Err("No API credential received".into());
    }

    if local {
        prepare_vocabulary();
    }
    let team = gateway.is_some();
    let connection = ConnectionSettings {
        model: DEFAULT_MODEL.into(),
        credential,
        gateway,
    };
    let connecting = Instant::now();
    let (mut socket, model) = connect(&connection, local)
        .await
        .map_err(|e| format!("Realtime session setup failed: {:?}", e.failure))?;
    let connection_ms = connecting.elapsed().as_millis() as u64;
    println!("OpenAI Realtime session ready, model={model}, setup_ms={connection_ms}");

    let settings = Arc::new(RwLock::new(PilotSettings {
        accent,
        version: BUILTIN_VERSION.into(),
        terms: Vec::new(),
    }));
    let events = RefCell::new(BufWriter::new(
        private_file(&out.join("events.jsonl")).map_err(|e| e.to_string())?,
    ));
    let sent_samples = Cell::new(0);
    let audio_updates = Cell::new(0u64);
    let audio_packets = Cell::new(0u64);
    let final_count = Cell::new(0u32);
    let start = Instant::now();

    let emit = |event: Event| -> Result<(), Failure> {
        if let Event::Audio {
            sent_samples: sent,
            sent_packets,
            ..
        } = event
        {
            audio_updates.set(audio_updates.get() + 1);
            audio_packets.set(sent_packets);
            sent_samples.set(sent);
            return Ok(());
        }
        if matches!(
            &event,
            Event::PilotCaption {
                final_text: true,
                ..
            } | Event::Caption {
                final_text: true,
                ..
            }
        ) {
            let count = final_count.get() + 1;
            final_count.set(count);
            if count.is_multiple_of(10) {
                println!("Realtime replay: {count} finalized caption segments");
            }
        }
        let mut writer = events.borrow_mut();
        let mut wire = serde_json::to_value(event).map_err(|_| Failure::WindowClosed)?;
        if wire["atMs"].is_null() {
            wire["atMs"] = json!(crate::realtime::millis(start));
        }
        serde_json::to_writer(&mut *writer, &wire).map_err(|_| Failure::WindowClosed)?;
        writeln!(&mut *writer).map_err(|_| Failure::WindowClosed)
    };

    let stop = CancellationToken::new();
    let end = CancellationToken::new();
    let (sender, mut frames) = mpsc::channel(12);
    let capture_stop = stop.clone();
    let playback_end = end.clone();
    emit(Event::Ready {
        model: model.clone(),
        at_ms: 0,
    })
    .map_err(|e| e.to_string())?;
    let playback = tokio::spawn(async move {
        let mut first_sample = 0;
        while first_sample < length / 2 {
            let count = (length / 2 - first_sample).min(FRAME_SAMPLES as u64);
            let mut chunk = vec![0; count as usize * 2];
            if pcm.read_exact(&mut chunk).is_err() {
                return;
            }
            let ready =
                start + Duration::from_secs_f64((first_sample + count) as f64 / SAMPLE_RATE as f64);
            tokio::time::sleep_until(tokio::time::Instant::from_std(ready)).await;
            if sender
                .send(AudioFrame {
                    first_sample,
                    pcm: chunk,
                    level: 0.0,
                })
                .await
                .is_err()
            {
                return;
            }
            first_sample += count;
        }
        playback_end.cancel();
        // Let the runtime observe the same stop order as a real capture device.
        capture_stop.cancelled().await;
    });

    let result = tokio::time::timeout(duration + Duration::from_secs(28), async {
        if local {
            stream_pilot(
                socket,
                connection,
                model.clone(),
                settings,
                &mut frames,
                &stop,
                &end,
                start,
                &emit,
            )
            .await
        } else {
            crate::realtime::stream(&mut socket, &mut frames, &stop, &end, start, &emit).await
        }
    })
    .await;
    playback.abort();
    events.borrow_mut().flush().map_err(|e| e.to_string())?;
    let status = match result {
        Ok(Ok(())) => "completed".to_owned(),
        Ok(Err(error)) => format!("failed: {error:?}"),
        Err(_) => "timed out".into(),
    };
    let summary = serde_json::json!({
        "schemaVersion": 2,
        "audioSha256": hash,
        "mode": if local { "pilot" } else { "cloud" },
        "accent": local.then_some(accent),
        "team": team,
        "vocabulary": local.then_some(BUILTIN_VERSION),
        "sourceModel": local.then_some(&asr["model"]),
        "sourceConfigSha256": local.then(|| sha256(TRANSCRIPTION.as_bytes())),
        "fieldModel": local.then_some(&template["model"]),
        "fieldConfigSha256": local.then(|| sha256(REQUEST_TEMPLATE.as_bytes())),
        "captionInstructionsSha256": sha256(if local { crate::dialogue::PILOT_INSTRUCTIONS } else { crate::realtime::INSTRUCTIONS }.as_bytes()),
        "paddingSamples": if local {0} else {crate::realtime::FINISH_PADDING_FRAMES * FRAME_SAMPLES},
        "audioUpdates": audio_updates.get(),
        "audioPackets": audio_packets.get(),
        "frameSamples": FRAME_SAMPLES,
        "model": model,
        "status": status,
        "connectionMs": connection_ms,
        "durationMs": duration.as_millis() as u64,
        "elapsedMs": start.elapsed().as_millis() as u64,
        "audioSentSamples": sent_samples.get(),
        "finalCaptionCount": final_count.get(),
    });
    let file = private_file(&out.join("run.json")).map_err(|e| e.to_string())?;
    serde_json::to_writer_pretty(file, &summary).map_err(|e| e.to_string())?;
    println!(
        "Realtime playback complete: status={status}, final_segments={}",
        final_count.get()
    );
    if status == "completed" && final_count.get() > 0 {
        Ok(())
    } else {
        Err("Replay did not complete with finalized captions".into())
    }
}

fn private_file(path: &Path) -> io::Result<std::fs::File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}
