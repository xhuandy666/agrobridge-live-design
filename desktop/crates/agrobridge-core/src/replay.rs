use std::cell::{Cell, RefCell};
use std::fs::OpenOptions;
use std::io::{self, BufWriter, Write};
use std::path::Path;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::capture::{AudioFrame, FRAME_SAMPLES, SAMPLE_RATE};
use crate::{
    Accent, BUILTIN_VERSION, ConnectionSettings, DEFAULT_MODEL, Event, Failure, PilotSettings,
    pilot::stream_pilot, prepare_vocabulary, realtime::connect,
};

/// Runs file audio through the production pilot at capture speed.
pub async fn run(pcm_path: &Path, out: &Path, gateway: Option<String>) -> Result<(), String> {
    let pcm = std::fs::read(pcm_path).map_err(|e| e.to_string())?;
    if pcm.is_empty() || pcm.len() % 2 != 0 {
        return Err("Expected nonempty 24 kHz mono signed 16-bit little-endian PCM".into());
    }
    let duration = Duration::from_secs_f64((pcm.len() / 2) as f64 / SAMPLE_RATE as f64);
    let mut credential = String::new();
    io::stdin()
        .read_line(&mut credential)
        .map_err(|e| e.to_string())?;
    let credential_len = credential.trim_end().len();
    credential.truncate(credential_len);
    if credential.is_empty() {
        return Err("No API credential received".into());
    }

    prepare_vocabulary();
    let connection = ConnectionSettings {
        model: DEFAULT_MODEL.into(),
        credential,
        gateway,
    };
    let connecting = Instant::now();
    let (socket, model) = connect(&connection, true)
        .await
        .map_err(|e| format!("Realtime session setup failed: {:?}", e.failure))?;
    let connection_ms = connecting.elapsed().as_millis() as u64;
    println!("OpenAI Realtime session ready, model={model}, setup_ms={connection_ms}");

    let settings = Arc::new(RwLock::new(PilotSettings {
        accent: Accent::Pakistan,
        version: BUILTIN_VERSION.into(),
        terms: Vec::new(),
    }));
    let events = RefCell::new(BufWriter::new(
        private_file(&out.join("events.jsonl")).map_err(|e| e.to_string())?,
    ));
    let sent_samples = Cell::new(0);
    let final_count = Cell::new(0u32);

    let emit = |event: Event| -> Result<(), Failure> {
        if let Event::Audio {
            sent_samples: sent, ..
        } = event
        {
            sent_samples.set(sent);
            return Ok(());
        }
        if let Event::PilotCaption {
            final_text: true, ..
        } = &event
        {
            let count = final_count.get() + 1;
            final_count.set(count);
            if count.is_multiple_of(10) {
                println!("Realtime replay: {count} finalized caption segments");
            }
        }
        let mut writer = events.borrow_mut();
        serde_json::to_writer(&mut *writer, &event).map_err(|_| Failure::WindowClosed)?;
        writeln!(&mut *writer).map_err(|_| Failure::WindowClosed)
    };

    let stop = CancellationToken::new();
    let end = CancellationToken::new();
    let (sender, mut frames) = mpsc::channel(12);
    let capture_stop = stop.clone();
    let playback_end = end.clone();
    let start = Instant::now();
    emit(Event::Ready {
        model: model.clone(),
        at_ms: 0,
    })
    .map_err(|e| e.to_string())?;
    let playback = tokio::spawn(async move {
        let mut first_sample = 0;
        for chunk in pcm.chunks(2 * FRAME_SAMPLES) {
            let count = (chunk.len() / 2) as u64;
            let ready =
                start + Duration::from_secs_f64((first_sample + count) as f64 / SAMPLE_RATE as f64);
            tokio::time::sleep_until(tokio::time::Instant::from_std(ready)).await;
            if sender
                .send(AudioFrame {
                    first_sample,
                    pcm: chunk.to_vec(),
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

    let result = tokio::time::timeout(
        duration + Duration::from_secs(28),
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
        ),
    )
    .await;
    playback.abort();
    events.borrow_mut().flush().map_err(|e| e.to_string())?;
    let status = match result {
        Ok(Ok(())) => "completed".to_owned(),
        Ok(Err(error)) => format!("failed: {error:?}"),
        Err(_) => "timed out".into(),
    };
    let summary = serde_json::json!({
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
