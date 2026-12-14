//! Real-time, loopback-only soak. Exercise the actual reader/writer and
//! standby rotation on the production clock without consuming API quota.
use super::*;
use futures_util::StreamExt;
use serde_json::Value;
use std::sync::Mutex;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{WebSocketStream, accept_async};

async fn reply(ws: &mut WebSocketStream<TcpStream>, value: Value) -> Result<(), Failure> {
    crate::realtime::send(ws, &value).await
}

async fn simulated_provider(tcp: TcpStream, jitter_ms: u64) -> Result<(), Failure> {
    let mut socket = accept_async(tcp).await.map_err(|_| Failure::Network)?;
    let mut committed = 0u64;
    while let Some(Ok(frame)) = socket.next().await {
        if !frame.is_text() {
            continue;
        }
        let msg: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
        match msg["type"].as_str().unwrap() {
            "session.update" => {
                let mut session = msg["session"].clone();
                session["model"] = json!("loopback");
                reply(
                    &mut socket,
                    json!({"type":"session.updated","session":session}),
                )
                .await?;
            }
            "input_audio_buffer.commit" => {
                committed += 1;
                if jitter_ms > 0 && committed.is_multiple_of(10) {
                    tokio::time::sleep(Duration::from_millis(jitter_ms)).await;
                }
                let id = format!("turn{committed}");
                reply(
                    &mut socket,
                    json!({"type":"input_audio_buffer.committed","item_id":id}),
                )
                .await?;
                // The synthetic endpoint does not accept text extraction requests.
                reply(&mut socket, json!({"type":"conversation.item.input_audio_transcription.failed","item_id":id})).await?;
            }
            "response.create" => {
                let metadata = &msg["response"]["metadata"];
                let id = format!("reply{}", metadata["sequence"]);
                reply(
                    &mut socket,
                    json!({"type":"response.created","response":{"id":id,"metadata":metadata}}),
                )
                .await?;
                reply(
                    &mut socket,
                    json!({"type":"response.output_text.delta","response_id":id,"delta":"收到"}),
                )
                .await?;
                reply(&mut socket, json!({"type":"response.done","response":{
                    "id":id,"status":"completed","output":[{"content":[{"type":"output_text","text":"收到。"}]}]
                }})).await?;
            }
            "conversation.item.delete" => {
                reply(
                    &mut socket,
                    json!({"type":"conversation.item.deleted","item_id":msg["item_id"]}),
                )
                .await?;
            }
            "input_audio_buffer.append" => {}
            _ => return Err(Failure::Configuration),
        }
    }
    Ok(())
}

#[derive(Default)]
struct Series {
    finals: u64,
    gaps: u64,
    switches: u32,
    restored: u32,
    peak: usize,
    warm: Vec<u64>,
    tail: Vec<u64>,
}

fn median(values: &mut [u64]) -> u64 {
    values.sort_unstable();
    values[(values.len() - 1) / 2]
}

#[tokio::test]
#[ignore = "65 min real clock, no external network"]
async fn loopback_soak() {
    let turns = std::env::var("AGROBRIDGE_SOAK_TURNS")
        .ok()
        .and_then(|n| n.parse::<u64>().ok())
        .unwrap_or(975);
    assert!((1..=3600).contains(&turns));
    let jitter_ms = std::env::var("AGROBRIDGE_SOAK_JITTER_MS")
        .ok()
        .and_then(|n| n.parse::<u64>().ok())
        .unwrap_or(0);
    assert!(jitter_ms <= 3000);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let settings = ConnectionSettings {
        model: "loopback".into(),
        credential: String::new(),
        gateway: Some(format!("ws://{}/realtime", listener.local_addr().unwrap())),
    };
    let server = tokio::spawn(async move {
        let mut peers = JoinSet::new();
        loop {
            tokio::select! {
                Ok((tcp,_)) = listener.accept() => { peers.spawn(simulated_provider(tcp, jitter_ms)); }
                Some(complete) = peers.join_next(), if !peers.is_empty() => { complete.unwrap().unwrap(); }
            }
        }
    });
    let (socket, model) = connect(&settings, true)
        .await
        .unwrap_or_else(|_| panic!("loopback setup failed"));
    let (tx, mut rx) = mpsc::channel(12);
    let stop = CancellationToken::new();
    let end = CancellationToken::new();
    let closed = stop.clone();
    let finish = end.clone();
    let start = Instant::now();
    println!(
        "soak_pid={} turns={turns} jitter_ms={jitter_ms}",
        std::process::id()
    );
    let playback = tokio::spawn(async move {
        let speech: Vec<u8> = std::iter::repeat_n(2000i16, FRAME_SAMPLES)
            .flat_map(i16::to_le_bytes)
            .collect();
        for i in 0..turns * 50 {
            tokio::time::sleep_until((start + Duration::from_millis(80 * (i + 1))).into()).await;
            let pcm = if i % 50 < 30 {
                speech.clone()
            } else {
                vec![0; FRAME_SAMPLES * 2]
            };
            tx.send(AudioFrame {
                first_sample: i * FRAME_SAMPLES as u64,
                pcm,
                level: 0.0,
            })
            .await
            .unwrap();
        }
        finish.cancel();
        closed.cancelled().await;
    });
    let series = Mutex::new(Series::default());
    stream_pilot(
        socket,
        settings,
        model,
        Arc::new(RwLock::new(PilotSettings::default())),
        &mut rx,
        &stop,
        &end,
        start,
        &|event| {
            let mut s = series.lock().unwrap();
            match event {
                Event::PilotCaption {
                    sequence,
                    final_text,
                    at_ms,
                    ..
                } => {
                    if final_text {
                        assert_eq!(sequence, s.finals + 1);
                        s.finals += 1;
                        if sequence.is_multiple_of(15) {
                            println!(
                                "minute={} final={} peak={} restored={}",
                                sequence / 15,
                                s.finals,
                                s.peak,
                                s.restored
                            );
                        }
                    } else {
                        let delay = at_ms - ((sequence - 1) * 4000 + 2400);
                        if sequence <= 15 {
                            s.warm.push(delay);
                        }
                        if sequence > turns.saturating_sub(15) {
                            s.tail.push(delay);
                        }
                    }
                }
                Event::PilotGap {
                    first_sequence,
                    sequence,
                    ..
                } => s.gaps += sequence - first_sequence + 1,
                Event::Recovery {
                    switching: true, ..
                } => s.switches += 1,
                Event::Restored { .. } => s.restored += 1,
                Event::Queue { pending, .. } => s.peak = s.peak.max(pending),
                _ => {}
            }
            Ok(())
        },
    )
    .await
    .unwrap();
    playback.await.unwrap();
    server.abort();
    let mut s = series.into_inner().unwrap();
    let warm = median(&mut s.warm);
    let tail = median(&mut s.tail);
    println!(
        "elapsed_ms={} final={} gaps={} rotations={} restored={} peak={} first_minute_p50_ms={warm} last_minute_p50_ms={tail}",
        start.elapsed().as_millis(),
        s.finals,
        s.gaps,
        s.switches,
        s.restored,
        s.peak
    );
    assert_eq!(s.finals, turns);
    assert_eq!(s.gaps, 0);
    assert!(s.peak <= 2);
    if turns >= 680 {
        assert!(s.switches >= 1 && s.switches == s.restored);
        assert!(warm.abs_diff(tail) <= 100);
    }
}
