use super::*;
use futures_util::StreamExt;
use serde_json::Value;
use std::sync::Mutex;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{WebSocketStream, accept_async, connect_async};

fn settings(gateway: Option<String>) -> ConnectionSettings {
    ConnectionSettings {
        model: "loopback".into(),
        credential: String::new(),
        gateway,
    }
}

fn span(sequence: u64) -> SourceSpan {
    SourceSpan {
        sequence,
        revision: 1,
        start_sample: sequence * 24_000,
        end_sample: (sequence + 1) * 24_000,
    }
}

fn job(sequence: u64) -> Job {
    let clip = span(sequence);
    Job {
        head: SegmentHead {
            sequence,
            start: clip.start_sample,
            overlap: 0,
        },
        end: Some(clip.end_sample),
        replay: Some(vec![0; 48_000]),
        sent: 48_000,
        revision: 1,
        submitted: Submitted::Waiting(Instant::now()),
    }
}

#[test]
fn an_unconfirmed_delete_or_another_input_forces_explicit_references() {
    let current = job(7);
    let mut protocol = Protocol::new(&settings(None));
    protocol.acknowledgements.push_back(7);
    assert!(protocol.sole_input(&current));
    protocol.cleanup.finished.push_back("old".into());
    assert!(!protocol.sole_input(&current));
    protocol.cleanup.confirm("old");
    assert!(protocol.sole_input(&current));
    protocol.acknowledgements.push_back(8);
    assert!(!protocol.sole_input(&current));
    protocol.acknowledgements.pop_back();
    protocol.direct = false;
    assert!(!protocol.sole_input(&current));
}

#[test]
fn disconnect_finalizes_missing_sources_and_discards_only_retried_evidence() {
    let started = Instant::now();
    let connection = settings(None);
    let mut protocol = Protocol::new(&connection);
    let mut extractor = Extractor::new(&connection);
    let mut queue = PilotQueue::default();
    queue.jobs.push_back(job(7));
    let mut captions = Captions::default();
    for sequence in [6, 7] {
        protocol.sources.insert(
            sequence.to_string(),
            PendingSource {
                span: span(sequence),
                deadline: started + SOURCE_WAIT,
            },
        );
        captions.remember_source(span(sequence), &format!("item {sequence}"));
    }
    let events = Mutex::new(Vec::new());
    disconnect(
        &mut protocol,
        &mut queue,
        &mut extractor,
        &mut captions,
        8 * 24_000,
        started,
        &|event| {
            events.lock().unwrap().push(event);
            Ok(())
        },
    )
    .unwrap();
    let events = events.into_inner().unwrap();
    assert!(matches!(
        events.as_slice(),
        [Event::InquiryFields {
            sequence: 6,
            status: InquiryStatus::SourceUnavailable,
            ..
        }]
    ));
    assert_eq!(queue.jobs.front().unwrap().revision, 2);
    assert_eq!(captions.context(&job(7)), "item 6");
    assert_eq!(captions.context(&job(8)), "");
}

#[test]
fn long_replay_window_and_recent_context_are_bounded_by_audio_time() {
    let mut queue = PilotQueue::default();
    let mut captions = Captions::default();
    let mut discarded = 0;
    for sequence in 1..=3900 {
        queue.jobs.push_back(job(sequence));
        queue.expire((sequence + 1) * 24_000, false);
        captions.remember_source(span(sequence), "earlier fragment");
        assert!(queue.jobs.len() <= 15);
        assert!(captions.recent.len() <= 6);
        discarded = queue.gaps.back().map_or(0, |g| g.sequence);
    }
    assert_eq!(discarded, 3885);
    assert_eq!(queue.gaps.len(), 1);
    assert_eq!(queue.jobs.front().unwrap().head.sequence, 3886);
}

async fn send(socket: &mut WebSocketStream<TcpStream>, message: Value) {
    crate::realtime::send(socket, &message).await.unwrap();
}

// The first connection drops immediately after a commit. Subsequent server
// handshakes stall for the requested outage. Each accepted item then receives
// a stale delta followed by exactly one valid, correlated response.
async fn provider(listener: TcpListener, down: Duration) {
    let (tcp, _) = listener.accept().await.unwrap();
    let mut first = accept_async(tcp).await.unwrap();
    while let Some(Ok(message)) = first.next().await {
        if message.is_text()
            && message
                .to_text()
                .unwrap()
                .contains("input_audio_buffer.commit")
        {
            break;
        }
    }
    drop(first);
    let available = Instant::now() + down;
    let mut socket = loop {
        let (tcp, _) = listener.accept().await.unwrap();
        let remaining = available.saturating_duration_since(Instant::now());
        if remaining > Duration::from_secs(9) {
            tokio::time::sleep(Duration::from_secs(8)).await;
            continue;
        }
        tokio::time::sleep(remaining).await;
        break accept_async(tcp).await.unwrap();
    };
    let mut count = 0;
    while let Some(Ok(message)) = socket.next().await {
        if !message.is_text() {
            continue;
        }
        let msg: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
        match msg["type"].as_str().unwrap() {
            "session.update" => {
                let mut session = msg["session"].clone();
                session["model"] = json!("loopback");
                send(
                    &mut socket,
                    json!({"type":"session.updated","session":session}),
                )
                .await;
            }
            "input_audio_buffer.commit" => {
                count += 1;
                let id = format!("clip{count}");
                send(
                    &mut socket,
                    json!({"type":"input_audio_buffer.committed","item_id":id}),
                )
                .await;
                send(&mut socket,json!({"type":"conversation.item.input_audio_transcription.failed","item_id":id})).await;
            }
            "response.create" => {
                let sequence = &msg["response"]["metadata"]["sequence"];
                let id = format!("r{sequence}");
                send(&mut socket,json!({"type":"response.created","response":{"id":id,"metadata":{"sequence":sequence}}})).await;
                send(&mut socket,json!({"type":"response.output_text.delta","response_id":"stale","delta":"过期"})).await;
                send(&mut socket,json!({"type":"response.done","response":{"id":id,"status":"completed","output":[{"content":[{"type":"output_text","text":format!("片段{sequence}")}]}]}})).await;
            }
            "conversation.item.delete" => {
                send(
                    &mut socket,
                    json!({"type":"conversation.item.deleted","item_id":msg["item_id"]}),
                )
                .await;
            }
            "input_audio_buffer.append" => {}
            other => panic!("Unexpected message {other}"),
        }
    }
}

async fn outage(seconds: u64) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/realtime", listener.local_addr().unwrap());
    let peer = tokio::spawn(provider(listener, Duration::from_secs(seconds)));
    let (socket, _) = connect_async(&url).await.unwrap();
    let (tx, mut frames) = mpsc::channel(12);
    let stop = CancellationToken::new();
    let end = CancellationToken::new();
    let total = seconds + 5;
    let done = end.clone();
    let captured = stop.clone();
    let started = Instant::now();
    let source = tokio::spawn(async move {
        for i in 0..total * 13 {
            tokio::time::sleep_until((started + Duration::from_millis((i + 1) * 80)).into()).await;
            let level = if i % 13 < 7 { 1000i16 } else { 0 };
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
        done.cancel();
        captured.cancelled().await;
    });
    let events = Mutex::new(Vec::new());
    tokio::time::timeout(
        Duration::from_secs(seconds + 26),
        stream_pilot(
            socket,
            settings(Some(url)),
            "loopback".into(),
            Arc::new(RwLock::new(PilotSettings::default())),
            &mut frames,
            &stop,
            &end,
            started,
            &|event| {
                events.lock().unwrap().push(event);
                Ok(())
            },
        ),
    )
    .await
    .unwrap()
    .unwrap();
    source.await.unwrap();
    peer.await.unwrap();
    let mut timeline = Vec::new();
    let mut lost = 0;
    let mut peak = 0;
    let mut restored = 0;
    for event in events.into_inner().unwrap() {
        match event {
            Event::PilotCaption {
                sequence,
                final_text,
                text,
                ..
            } => {
                assert!(final_text && !text.contains("过期"));
                timeline.push(sequence);
            }
            Event::PilotGap {
                first_sequence,
                sequence,
                ..
            } => {
                lost += sequence - first_sequence + 1;
                timeline.extend(first_sequence..=sequence);
            }
            Event::Queue { buffered_ms, .. } => peak = peak.max(buffered_ms),
            Event::Restored { .. } => restored += 1,
            _ => {}
        }
    }
    assert_eq!(timeline, (1..=total).collect::<Vec<_>>());
    assert_eq!(restored, 1);
    assert!(peak <= 15_000);
    if seconds <= 5 {
        assert_eq!(lost, 0);
    } else {
        assert!(lost > 0 && lost < total);
    }
    println!(
        "outage={seconds}s total={total} finalized={} explicit_gaps={lost} peak_buffer_ms={peak} restored={restored}",
        total - lost
    );
}

#[tokio::test]
#[ignore = "real-time, local loopback only"]
async fn five_second_disconnect() {
    outage(5).await;
}

#[tokio::test]
#[ignore = "real-time, local loopback only"]
async fn twenty_second_disconnect() {
    outage(20).await;
}

#[test]
fn a_commit_deadline_begins_when_written_and_remains_bounded() {
    let now = Instant::now();
    let mut protocol = Protocol::new(&settings(None));
    let mut pending = job(12);
    pending.submitted = Submitted::Queued;
    assert!(!protocol.commit_overdue(&pending, now + Duration::from_secs(7)));
    pending.submitted = Submitted::Waiting(now);
    assert!(protocol.commit_overdue(&pending, now + Duration::from_secs(6)));
    protocol.rtt_ms = 3200;
    assert!(!protocol.commit_overdue(&pending, now + Duration::from_secs(6)));
    protocol.rtt_ms = 8000;
    assert!(protocol.commit_overdue(&pending, now + Duration::from_secs(10)));
}
