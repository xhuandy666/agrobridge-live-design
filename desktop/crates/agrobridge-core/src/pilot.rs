use std::collections::VecDeque;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio::time::{MissedTickBehavior, timeout};
use tokio_util::sync::CancellationToken;

use crate::capture::{AudioFrame, FRAME_SAMPLES, SAMPLE_RATE};
use crate::dialogue::{PILOT_INSTRUCTIONS, Subtitle, parse_subtitle, trim_overlap};
use crate::realtime::{
    ConnectionSettings, ServerEvent, Socket, connect, millis, receive, send, upload,
};
use crate::segment::{Segment, Segmenter};
use crate::{Event, Failure, PilotSettings};

const RETAINED_SAMPLES: u64 = SAMPLE_RATE as u64 * 15;
const PRECONNECT: Duration = Duration::from_secs(45 * 60);
const HARD_ROTATION: Duration = Duration::from_secs(58 * 60);
const DRAIN_LIMIT: Duration = Duration::from_secs(18);
const MAX_PENDING: usize = 32;
const RESPONSE_LIMIT: Duration = Duration::from_secs(14);

struct Connection {
    socket: Socket,
    since: Instant,
    model: String,
    completed_items: VecDeque<String>,
}

struct Attempt {
    revision: u32,
    audio: Arc<Segment>,
}

struct Gap {
    first_sequence: u64,
    sequence: u64,
    start_sample: u64,
    end_sample: u64,
}

fn note_gap(gap: &mut Option<Gap>, audio: &Segment) {
    let entry = gap.get_or_insert(Gap {
        first_sequence: audio.sequence,
        sequence: audio.sequence,
        start_sample: audio.start,
        end_sample: audio.end,
    });
    entry.first_sequence = entry.first_sequence.min(audio.sequence);
    entry.sequence = entry.sequence.max(audio.sequence);
    entry.start_sample = entry.start_sample.min(audio.start);
    entry.end_sample = entry.end_sample.max(audio.end);
}

fn emit_gap(
    gap: &mut Option<Gap>,
    emit: &impl Fn(Event) -> Result<(), Failure>,
) -> Result<(), Failure> {
    if let Some(Gap {
        first_sequence,
        sequence,
        start_sample,
        end_sample,
    }) = gap.take()
    {
        emit(Event::PilotGap {
            first_sequence,
            sequence,
            start_sample,
            end_sample,
        })?;
    }
    Ok(())
}

type Translation = Result<(Connection, Subtitle, Value), Failure>;

#[allow(clippy::too_many_arguments)]
pub(crate) async fn stream_pilot(
    socket: Socket,
    settings: ConnectionSettings,
    vocabulary: Arc<RwLock<PilotSettings>>,
    frames: &mut mpsc::Receiver<AudioFrame>,
    capture_stop: &CancellationToken,
    end: &CancellationToken,
    started: Instant,
    emit: &impl Fn(Event) -> Result<(), Failure>,
) -> Result<(), Failure> {
    let mut connection = Some(Connection {
        socket,
        since: Instant::now(),
        model: settings.model.clone(),
        completed_items: VecDeque::new(),
    });
    let mut opened_at = Instant::now();
    let mut backup = None::<Connection>;
    let mut connecting = JoinSet::new();
    let mut translations = JoinSet::<Translation>::new();
    let (update_tx, mut updates) = mpsc::channel::<(u64, u32, Event)>(64);
    let mut segmenter = Segmenter::default();
    let mut queue = VecDeque::<Attempt>::new();
    let mut active = None::<Attempt>;
    let mut recent = VecDeque::<String>::new();
    let mut prior_english = String::new();
    let mut discarded = None;
    let mut capture_ended = false;
    let mut closing = None::<Instant>;
    let mut next_connection = Instant::now();
    let mut retries = 0u32;
    let mut sent_samples = 0;
    let mut recovery_shown = false;
    let mut tick = tokio::time::interval(Duration::from_millis(100));
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            _ = end.cancelled(), if closing.is_none() => {
                closing = Some(Instant::now());
                capture_stop.cancel();
                emit(Event::Stopping)?;
            }
            incoming = frames.recv(), if !capture_ended => {
                if let Some(frame) = incoming {
                    if frame.first_sample != segmenter.cursor() {
                        return Err(Failure::Capture);
                    }
                    let level = frame.level;
                    queue.extend(segmenter.push(frame).into_iter().map(|audio| Attempt { revision: 1, audio: Arc::new(audio) }));
                    emit(Event::Audio { level, sent_samples })?;
                } else if closing.is_some() {
                    capture_ended = true;
                    queue.extend(segmenter.finish().into_iter().map(|audio| Attempt { revision: 1, audio: Arc::new(audio) }));
                } else {
                    return Err(Failure::Capture);
                }
            }
            Some((sequence, revision, event)) = updates.recv() => {
                if active.as_ref().is_some_and(|job| job.audio.sequence == sequence && job.revision == revision) {
                    emit(event)?;
                }
            }
            Some(result) = translations.join_next(), if !translations.is_empty() => {
                let attempt = active.take().ok_or(Failure::Translation)?;
                match result.map_err(|_| Failure::Translation)? {
                    Ok((current, subtitle, usage)) => {
                        connection = Some(current);
                        if !subtitle.chinese.is_empty() {
                            emit_gap(&mut discarded, emit)?;
                            let english = if attempt.audio.overlap != 0 {
                                trim_overlap(&prior_english, &subtitle.english)
                            } else {
                                subtitle.english
                            };
                            prior_english.clone_from(&english);
                            recent.push_back(format!("{} / {}", subtitle.chinese, english).chars().take(240).collect());
                            if recent.len() > 6 { recent.pop_front(); }
                            emit(caption_event(&attempt, Subtitle { english, ..subtitle }, true, started))?;
                        } else {
                            note_gap(&mut discarded, &attempt.audio);
                        }
                        sent_samples += attempt.audio.pcm.len() as u64 / 2;
                        emit(Event::Audio { level: 0.0, sent_samples })?;
                        if !usage.is_null() {
                            emit(Event::Usage {
                                input: usage["input_tokens"].as_u64().unwrap_or(0),
                                output: usage["output_tokens"].as_u64().unwrap_or(0),
                                cached: usage["input_token_details"]["cached_tokens"].as_u64().unwrap_or(0),
                                audio_input: usage["input_token_details"]["audio_tokens"].as_u64().unwrap_or(0),
                            })?;
                        }
                    }
                    Err(error) if terminal(&error) => return Err(error),
                    Err(error) => {
                        if segmenter.cursor().saturating_sub(attempt.audio.start) <= RETAINED_SAMPLES && attempt.revision < 4 {
                            queue.push_front(Attempt { revision: attempt.revision + 1, ..attempt });
                        } else {
                            note_gap(&mut discarded, &attempt.audio);
                        }
                        retries = retries.saturating_add(1);
                        next_connection = Instant::now() + backoff(retries, &error);
                    }
                }
            }
            Some(result) = connecting.join_next(), if !connecting.is_empty() => {
                match result.map_err(|_| Failure::Network)? {
                    Ok(new) => {
                        backup = Some(new);
                        retries = 0;
                    }
                    Err(error) if terminal(&error) && connection.is_none() && active.is_none() => return Err(error),
                    Err(error) => {
                        retries = retries.saturating_add(1);
                        next_connection = Instant::now() + backoff(retries, &error);
                    }
                }
            }
            incoming = idle_socket(&mut connection), if connection.is_some() => {
                if incoming.is_err() {
                    connection = None;
                    next_connection = Instant::now();
                }
            }
            _ = tick.tick() => {}
        }

        // Preserve order when an older segment is still being translated.
        while queue.front().is_some_and(|job| {
            segmenter.cursor().saturating_sub(job.audio.start) > RETAINED_SAMPLES
                || queue.len() > MAX_PENDING
        }) {
            if let Some(job) = queue.pop_front() {
                note_gap(&mut discarded, &job.audio);
            }
        }
        if closing.is_some_and(|time| time.elapsed() >= DRAIN_LIMIT) {
            if let Some(job) = active.take() {
                note_gap(&mut discarded, &job.audio);
            }
            for job in queue.drain(..) {
                note_gap(&mut discarded, &job.audio);
            }
            emit_gap(&mut discarded, emit)?;
            return Ok(());
        }
        if capture_ended && active.is_none() && queue.is_empty() {
            emit_gap(&mut discarded, emit)?;
            return Ok(());
        }

        if active.is_none() {
            if let Some(new) = backup.take() {
                opened_at = new.since;
                let model = new.model.clone();
                // The in-flight request on the previous connection has already finished.
                connection = Some(new);
                recovery_shown = false;
                emit(Event::Restored { model })?;
            }
            if opened_at.elapsed() >= HARD_ROTATION {
                connection = None;
            }
            if queue.is_empty() {
                emit_gap(&mut discarded, emit)?;
            }
        }
        let rotating =
            opened_at.elapsed() >= PRECONNECT && (active.is_some() || connection.is_some());
        let disconnected = active.is_none() && connection.is_none();
        if (rotating || disconnected)
            && backup.is_none()
            && connecting.is_empty()
            && Instant::now() >= next_connection
        {
            let config = settings.clone();
            connecting.spawn(async move {
                let (socket, model) = connect(&config, true).await?;
                Ok(Connection {
                    socket,
                    model,
                    since: Instant::now(),
                    completed_items: VecDeque::new(),
                })
            });
            let queued_ms = queue.front().map_or(0, |job| {
                segmenter.cursor().saturating_sub(job.audio.start) / 24
            });
            if !recovery_shown || queued_ms > 0 {
                emit(Event::Recovery {
                    queued_ms,
                    switching: rotating,
                })?;
                recovery_shown = true;
            }
        }
        if active.is_none()
            && !queue.is_empty()
            && let Some(current) = connection.take()
            && let Some(attempt) = queue.pop_front()
        {
            let audio = Arc::clone(&attempt.audio);
            let revision = attempt.revision;
            let tx = update_tx.clone();
            let history = recent
                .iter()
                .map(String::as_str)
                .collect::<Vec<_>>()
                .join("\n");
            let config = vocabulary
                .read()
                .map_err(|_| Failure::Configuration)?
                .clone();
            let (guidance, entries, characters) = config.guidance(&history);
            emit(Event::Vocabulary {
                version: config.version,
                entries,
                characters,
            })?;
            translations.spawn(async move {
                let job = Attempt { audio, revision };
                timeout(
                    RESPONSE_LIMIT,
                    translate(current, &job, guidance, history, started, tx),
                )
                .await
                .map_err(|_| Failure::ResponseTimeout)?
            });
            active = Some(attempt);
        }
    }
}

fn terminal(error: &Failure) -> bool {
    matches!(
        error,
        Failure::Authorization
            | Failure::Configuration
            | Failure::WindowClosed
            | Failure::TeamQuota
    )
}

fn backoff(attempts: u32, error: &Failure) -> Duration {
    let millis = 500 * 2u64.pow(attempts.saturating_sub(1).min(4));
    Duration::from_millis(if matches!(error, Failure::RateLimit) {
        millis.max(3_000)
    } else {
        millis
    })
}

async fn idle_socket(connection: &mut Option<Connection>) -> Result<(), Failure> {
    let current = connection.as_mut().ok_or(Failure::Network)?;
    match receive(current.socket.next().await)? {
        ServerEvent::Error { error } => Err(error.failure()),
        _ => Ok(()),
    }
}

fn caption_event(
    attempt: &Attempt,
    subtitle: Subtitle,
    final_text: bool,
    started: Instant,
) -> Event {
    Event::PilotCaption {
        sequence: attempt.audio.sequence,
        revision: attempt.revision,
        start_sample: attempt.audio.start,
        end_sample: attempt.audio.end,
        text: subtitle.chinese,
        english: subtitle.english,
        fields: subtitle.fields,
        final_text,
        at_ms: millis(started),
    }
}

async fn translate(
    mut connection: Connection,
    attempt: &Attempt,
    guidance: String,
    history: String,
    started: Instant,
    updates: mpsc::Sender<(u64, u32, Event)>,
) -> Translation {
    let socket = &mut connection.socket;
    let sequence = attempt.audio.sequence;
    let revision = attempt.revision;
    let publish = async |event| {
        updates
            .send((sequence, revision, event))
            .await
            .map_err(|_| Failure::WindowClosed)
    };

    for frame in attempt.audio.pcm.chunks(FRAME_SAMPLES * 2) {
        upload(socket, frame).await?;
    }
    send(socket, &json!({"type":"input_audio_buffer.commit"})).await?;
    let item_id = loop {
        match receive(socket.next().await)? {
            ServerEvent::Committed { item_id } => break item_id,
            ServerEvent::Error { error } => return Err(error.failure()),
            _ => {}
        }
    };

    let instructions = format!(
        "{PILOT_INSTRUCTIONS}\n{guidance}\nOverlap samples: {}.\nReference subtitles only:\n{history}",
        attempt.audio.overlap
    );
    publish(Event::Requested {
        sequence,
        at_ms: millis(started),
        vad_start_ms: Some(attempt.audio.start / 24),
        vad_end_ms: Some(attempt.audio.end / 24),
    })
    .await?;
    send(socket, &json!({"type":"response.create", "response":{
        "conversation":"none", "metadata":{"sequence":sequence.to_string()}, "output_modalities":["text"],
        "input":[{"type":"item_reference","id":item_id}], "instructions":instructions
    }})).await?;
    let mut response_id = None;
    let mut draft = String::new();
    loop {
        match receive(socket.next().await)? {
            ServerEvent::ResponseCreated { response } => {
                if response
                    .metadata
                    .as_ref()
                    .and_then(|meta| meta.get("sequence"))
                    .and_then(|value| value.parse::<u64>().ok())
                    == Some(sequence)
                {
                    response_id = Some(response.id);
                }
            }
            ServerEvent::Delta {
                response_id: id,
                delta,
            } if response_id.as_ref() == Some(&id) => {
                draft.push_str(&delta);
                publish(caption_event(
                    attempt,
                    parse_subtitle(&draft, false),
                    false,
                    started,
                ))
                .await?;
            }
            ServerEvent::Done { response } if response_id.as_ref() == Some(&response.id) => {
                if response.status.as_deref() != Some("completed") {
                    return Err(Failure::Translation);
                }
                let complete: String = response
                    .output
                    .iter()
                    .filter_map(|item| item["content"].as_array())
                    .flatten()
                    .filter(|part| part["type"] == "output_text")
                    .filter_map(|part| part["text"].as_str())
                    .collect();
                let subtitle = parse_subtitle(
                    if complete.is_empty() {
                        &draft
                    } else {
                        &complete
                    },
                    true,
                );
                connection.completed_items.push_back(item_id);
                if connection.completed_items.len() > 2
                    && let Some(old) = connection.completed_items.front()
                {
                    // Result is already complete; a cleanup failure must not replay the utterance.
                    if send(
                        socket,
                        &json!({"type":"conversation.item.delete","item_id":old}),
                    )
                    .await
                    .is_ok()
                    {
                        connection.completed_items.pop_front();
                    }
                }
                return Ok((connection, subtitle, response.usage));
            }
            ServerEvent::Error { error } => return Err(error.failure()),
            _ => {}
        }
    }
}
