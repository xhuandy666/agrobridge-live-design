//! Repeatable measurements with a fixed network and provider budget.
//! Real audio scheduling, synthetic tones, no inference or network service.
use super::*;
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use std::sync::Mutex;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{accept_async, connect_async, tungstenite::Message};

const TURN_MS: u64 = 2400;
const SPEECH_MS: u64 = 800;
const TURNS: u64 = 10;

async fn peer(tcp: TcpStream, rtt_ms: u64) {
    let socket = accept_async(tcp).await.unwrap();
    let (mut writer, mut reader) = socket.split();
    let (send, mut responses) = mpsc::channel::<(Instant, Value)>(16);
    let send_task = tokio::spawn(async move {
        while let Some((due, event)) = responses.recv().await {
            tokio::time::sleep_until(due.into()).await;
            if writer
                .send(Message::Text(event.to_string().into()))
                .await
                .is_err()
            {
                break;
            }
        }
    });
    let mut turn = 0;
    while let Some(Ok(message)) = reader.next().await {
        if !message.is_text() {
            continue;
        }
        let event: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
        let due = Instant::now() + Duration::from_millis(rtt_ms);
        let deliver = |when, value| send.try_send((when, value)).unwrap();
        match event["type"].as_str().unwrap() {
            "input_audio_buffer.append" => {}
            "input_audio_buffer.commit" => {
                turn += 1;
                let id = format!("clip{turn}");
                deliver(
                    due,
                    json!({"type":"input_audio_buffer.committed","item_id":id}),
                );
                deliver(
                    due,
                    json!({"type":"conversation.item.input_audio_transcription.failed","item_id":id}),
                );
            }
            "response.create" => {
                let response = &event["response"];
                let id = format!("r{turn}");
                assert_eq!(response["metadata"]["sequence"], turn.to_string());
                if let Some(items) = response["input"].as_array() {
                    assert_eq!(items[0]["id"], format!("clip{turn}"));
                }
                deliver(
                    due,
                    json!({"type":"response.created","response":{"id":id,"metadata":response["metadata"]}}),
                );
                let first = due + Duration::from_millis(300);
                deliver(
                    first,
                    json!({"type":"response.output_text.delta","response_id":id,"delta":"测试字幕"}),
                );
                deliver(
                    first + Duration::from_millis(50),
                    json!({"type":"response.done","response":{
                        "id":id,"status":"completed","output":[{"content":[{"type":"output_text","text":"测试字幕。"}]}]
                    }}),
                );
            }
            "conversation.item.delete" => {
                deliver(
                    due,
                    json!({"type":"conversation.item.deleted","item_id": event["item_id"]}),
                );
            }
            other => panic!("Unexpected command {other}"),
        }
    }
    drop(send);
    send_task.await.unwrap();
}

#[tokio::test]
#[ignore = "24 s, deterministic delayed loopback provider"]
async fn fixed_rtt() {
    let rtt = std::env::var("AGROBRIDGE_TEST_RTT_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(300);
    assert!(rtt <= 350);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let provider = tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        peer(tcp, rtt).await;
    });
    let (socket, _) = connect_async(format!("ws://{address}")).await.unwrap();
    let (tx, mut rx) = mpsc::channel(12);
    let stop = CancellationToken::new();
    let end = CancellationToken::new();
    let closed = stop.clone();
    let finish = end.clone();
    let start = Instant::now();
    let playback = tokio::spawn(async move {
        for i in 0..TURNS * TURN_MS / 80 {
            tokio::time::sleep_until((start + Duration::from_millis((i + 1) * 80)).into()).await;
            let volume = if i * 80 % TURN_MS < SPEECH_MS {
                1600i16
            } else {
                0
            };
            let pcm = std::iter::repeat_n(volume, FRAME_SAMPLES)
                .flat_map(i16::to_le_bytes)
                .collect();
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
    let events = Mutex::new(Vec::new());
    let connection = ConnectionSettings {
        model: "loopback".into(),
        credential: String::new(),
        gateway: None,
    };
    stream_pilot(
        socket,
        connection,
        "loopback".into(),
        Arc::new(RwLock::new(PilotSettings::default())),
        &mut rx,
        &stop,
        &end,
        start,
        &|e| {
            events.lock().unwrap().push(e);
            Ok(())
        },
    )
    .await
    .unwrap();
    playback.await.unwrap();
    provider.await.unwrap();
    let mut latencies = Vec::new();
    let mut finals = 0;
    for e in events.into_inner().unwrap() {
        match e {
            Event::PilotCaption {
                sequence,
                at_ms,
                final_text: false,
                ..
            } => {
                let last_voiced = (sequence - 1) * TURN_MS + SPEECH_MS;
                latencies.push(at_ms - last_voiced);
            }
            Event::PilotCaption {
                final_text: true, ..
            } => finals += 1,
            Event::Recovery { .. } | Event::PilotGap { .. } => {
                panic!("unexpected loss in fixed RTT run")
            }
            _ => {}
        }
    }
    assert_eq!(latencies.len(), TURNS as usize);
    assert_eq!(finals, TURNS);
    latencies.sort_unstable();
    println!(
        "fixed_rtt_ms={rtt} service_ms=300 first_han_p50_ms={} first_han_p95_ms={} samples={latencies:?}",
        latencies[(latencies.len() - 1) / 2],
        latencies.last().unwrap()
    );
}

#[tokio::test]
#[ignore = "controlled slow acknowledgement on an actual loopback WebSocket"]
async fn slow_but_live_commit() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("ws://{}/realtime", listener.local_addr().unwrap());
    let peer = tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let mut socket = accept_async(tcp).await.unwrap();
        let mut ping = false;
        let mut committed = false;
        let start = Instant::now();
        while let Some(Ok(message)) = socket.next().await {
            if let Message::Ping(data) = message {
                if !ping {
                    ping = true;
                    tokio::time::sleep_until((start + Duration::from_millis(3200)).into()).await;
                    if socket.send(Message::Pong(data)).await.is_err() {
                        break;
                    }
                }
            } else if message.is_text() {
                let request: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
                if request["type"] == "input_audio_buffer.commit" {
                    committed = true;
                }
                if request["type"] == "response.create" {
                    let metadata = &request["response"]["metadata"];
                    crate::realtime::send(&mut socket,&json!({"type":"response.created","response":{"id":"r1","metadata":metadata}})).await.unwrap();
                    crate::realtime::send(&mut socket,&json!({"type":"response.done","response":{
                        "id":"r1","status":"completed","output":[{"content":[{"type":"output_text","text":"正常结束"}]}]
                    }})).await.unwrap();
                }
            }
            if ping && committed {
                tokio::time::sleep_until((start + Duration::from_millis(6500)).into()).await;
                if crate::realtime::send(
                    &mut socket,
                    &json!({"type":"input_audio_buffer.committed","item_id":"first"}),
                )
                .await
                .is_err()
                {
                    break;
                }
                if crate::realtime::send(&mut socket,&json!({"type":"conversation.item.input_audio_transcription.failed","item_id":"first"})).await.is_err() { break; }
                committed = false;
            }
        }
    });
    let (socket, _) = connect_async(&endpoint).await.unwrap();
    let (tx, mut rx) = mpsc::channel(16);
    let stop = CancellationToken::new();
    let end = CancellationToken::new();
    for i in 0..15 {
        let level = if i < 10 { 1200i16 } else { 0 };
        let pcm = std::iter::repeat_n(level, FRAME_SAMPLES)
            .flat_map(i16::to_le_bytes)
            .collect();
        tx.send(AudioFrame {
            first_sample: i * FRAME_SAMPLES as u64,
            pcm,
            level: 0.0,
        })
        .await
        .unwrap();
    }
    end.cancel();
    let closed = stop.clone();
    let sender = tokio::spawn(async move {
        closed.cancelled().await;
        drop(tx);
    });
    let outcome = Mutex::new((0u64, 0u64, 0u64));
    let settings = ConnectionSettings {
        model: "loopback".into(),
        credential: String::new(),
        gateway: Some(endpoint),
    };
    let result = tokio::time::timeout(
        Duration::from_secs(10),
        stream_pilot(
            socket,
            settings,
            "loopback".into(),
            Arc::new(RwLock::new(PilotSettings::default())),
            &mut rx,
            &stop,
            &end,
            Instant::now(),
            &|event| {
                let mut counts = outcome.lock().unwrap();
                match event {
                    Event::TransportRtt { millis } => counts.0 = counts.0.max(millis),
                    Event::Recovery { .. } => {
                        counts.1 += 1;
                        return Err(Failure::WindowClosed);
                    }
                    Event::PilotCaption {
                        final_text: true, ..
                    } => counts.2 += 1,
                    _ => {}
                }
                Ok(())
            },
        ),
    )
    .await
    .unwrap();
    sender.await.unwrap();
    peer.abort();
    let (rtt, recoveries, finals) = outcome.into_inner().unwrap();
    println!(
        "loopback prior_rtt_ms={rtt} simulated_ack_at_ms=6500 recoveries={recoveries} finals={finals}"
    );
    assert!(rtt > 2800);
    assert!(result.is_ok() && (recoveries, finals) == (0, 1));
}
