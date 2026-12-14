use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use serde_json::json;
use tokio::{sync::mpsc, task::JoinSet};
use tokio_util::sync::CancellationToken;

use crate::capture::{AudioFrame, FRAME_SAMPLES, SAMPLE_RATE};
use crate::dialogue::{
    PILOT_INSTRUCTIONS, final_subtitle, translated_subtitle, trim_chinese_overlap,
};
use crate::inquiry::{self, Extractor, InquiryStatus, SOURCE_WAIT, SourceSpan};
use crate::pilot_link::{Command, Link, LinkEvent};
use crate::realtime::{
    ApiError, ConnectError, ConnectionSettings, RateLimit, ServerEvent, Socket, connect, millis,
};
use crate::segment::{SegmentHead, SegmentUpdate, Segmenter};
use crate::{Event, Failure, PilotSettings};

const RETAINED_SAMPLES: u64 = SAMPLE_RATE as u64 * 15;
const PRECONNECT: Duration = Duration::from_secs(45 * 60);
const HARD_ROTATION: Duration = Duration::from_secs(58 * 60);
const DRAIN_LIMIT: Duration = Duration::from_secs(18);
const RESPONSE_LIMIT: Duration = Duration::from_secs(15);
const COMMIT_LIMIT: Duration = Duration::from_secs(5);
const ROTATION_DRAIN: Duration = Duration::from_secs(10);
const MAX_PENDING: usize = 32;

#[derive(Debug)]
enum Submitted {
    Unsent,
    Queued,
    Waiting(Instant),
    Committed(String),
}

struct Job {
    head: SegmentHead,
    end: Option<u64>,
    replay: Option<Vec<u8>>,
    sent: usize,
    revision: u32,
    submitted: Submitted,
}

impl Job {
    fn timing(&self, stage: &'static str, started: Instant) -> Event {
        Event::PilotTiming {
            sequence: self.head.sequence,
            revision: self.revision,
            stage,
            at_ms: millis(started),
        }
    }
}

struct ResponseInFlight {
    sequence: u64,
    id: Option<String>,
    requested: Instant,
    draft: String,
}

#[derive(Default)]
struct AudioPacer {
    next: Option<Instant>,
}

impl AudioPacer {
    fn ready(&self, now: Instant) -> bool {
        self.next.is_none_or(|next| now >= next)
    }

    fn sent(&mut self, now: Instant, bytes: usize, speed: f64) {
        self.next =
            Some(now + Duration::from_secs_f64(bytes as f64 / 2.0 / SAMPLE_RATE as f64 / speed));
    }
}

#[derive(Default)]
struct Limits(BTreeMap<String, Instant>);

impl Limits {
    fn update(&mut self, bounds: Vec<RateLimit>, now: Instant) {
        for bound in bounds {
            if bound.remaining != Some(0) {
                self.0.remove(&bound.name);
            } else if let Some(seconds) = bound
                .reset_seconds
                .filter(|time| time.is_finite() && *time >= 0.0)
            {
                self.0.insert(bound.name, now + safe_delay(seconds));
            }
        }
    }

    fn until(&self, now: Instant) -> Option<Instant> {
        self.0
            .values()
            .copied()
            .filter(|instant| *instant > now)
            .max()
    }
}

fn safe_delay(seconds: f64) -> Duration {
    // Provider-supplied values must fit the platform's monotonic clock.
    Duration::from_secs_f64(seconds.min(f64::from(u32::MAX)))
}

struct PendingDelete {
    id: String,
    event_id: String,
    deadline: Instant,
}

#[derive(Default)]
struct HistoryCleanup {
    keep_last: usize,
    finished: VecDeque<String>,
    pending: Option<PendingDelete>,
    attempt: u64,
    try_at: Option<Instant>,
}

impl HistoryCleanup {
    fn confirm(&mut self, item_id: &str) {
        if self
            .pending
            .as_ref()
            .is_some_and(|pending| pending.id == item_id)
        {
            self.pending = None;
        }
        self.finished.retain(|id| id != item_id);
    }

    fn reply_to_error(&mut self, error: &ApiError, now: Instant) -> bool {
        let Some(pending) = &self.pending else {
            return false;
        };
        if error.event_id.as_ref() != Some(&pending.event_id) {
            return false;
        }
        match error.code.as_deref() {
            Some("item_not_found" | "conversation_item_not_found") => {
                let id = pending.id.clone();
                self.confirm(&id);
            }
            _ => {
                self.pending = None;
                self.try_at = Some(now + retry_hint(error).unwrap_or(Duration::from_secs(2)));
            }
        }
        true
    }

    fn advance(
        &mut self,
        link: &Link,
        sources: &BTreeMap<String, PendingSource>,
        now: Instant,
    ) -> Result<(), Failure> {
        if self
            .pending
            .as_ref()
            .is_some_and(|pending| now >= pending.deadline)
        {
            self.pending = None;
        }
        if self.finished.len() > 32 {
            return Err(Failure::Translation);
        }
        if self.finished.len() <= self.keep_last
            || self.pending.is_some()
            || self.try_at.is_some_and(|at| now < at)
        {
            return Ok(());
        }
        if let Some(id) = self
            .finished
            .front()
            .filter(|id| !sources.contains_key(*id))
        {
            let event_id = format!("agrobridge-delete-{}", self.attempt + 1);
            if link.enqueue(Command::Control(json!({
                "event_id": event_id,
                "type": "conversation.item.delete",
                "item_id": id
            })))? {
                self.attempt += 1;
                self.pending = Some(PendingDelete {
                    id: id.clone(),
                    event_id,
                    deadline: now + Duration::from_secs(4),
                });
            }
        }
        Ok(())
    }
}

struct PendingSource {
    span: SourceSpan,
    deadline: Instant,
}

#[derive(Default)]
struct Protocol {
    direct: bool,
    rtt_ms: u64,
    writing: Option<u64>,
    acknowledgements: VecDeque<u64>,
    seen_items: VecDeque<String>,
    sources: BTreeMap<String, PendingSource>,
    active: Option<ResponseInFlight>,
    cleanup: HistoryCleanup,
    pacer: AudioPacer,
    limits: Limits,
}

impl Protocol {
    fn new(connection: &ConnectionSettings) -> Self {
        let direct = connection.gateway.is_none();
        Self {
            direct,
            cleanup: HistoryCleanup {
                keep_last: if direct { 0 } else { 2 },
                ..HistoryCleanup::default()
            },
            ..Self::default()
        }
    }

    // On the direct, client-committed connection our responses never append
    // to conversation history. The sole outstanding input is therefore
    // unambiguous once all previous deletions have been acknowledged.
    fn sole_input(&self, job: &Job) -> bool {
        self.direct
            && matches!(job.submitted, Submitted::Queued | Submitted::Waiting(_))
            && self.cleanup.finished.is_empty()
            && self.cleanup.pending.is_none()
            && self.acknowledgements.len() == 1
            && self.acknowledgements.front() == Some(&job.head.sequence)
    }

    fn commit_overdue(&self, job: &Job, now: Instant) -> bool {
        let allowance = Duration::from_millis(self.rtt_ms.saturating_mul(2).saturating_add(1000))
            .clamp(COMMIT_LIMIT, Duration::from_secs(9));
        matches!(job.submitted, Submitted::Waiting(at) if now.saturating_duration_since(at) > allowance)
    }
}

#[derive(Default)]
struct Captions {
    previous_chinese: String,
    recent: BTreeMap<u64, (u64, String)>,
}

#[derive(Default)]
struct PilotQueue {
    jobs: VecDeque<Job>,
    gaps: VecDeque<Gap>,
}

struct Gap {
    first_sequence: u64,
    sequence: u64,
    start_sample: u64,
    end_sample: u64,
}

impl PilotQueue {
    fn extend(&mut self, updates: Vec<SegmentUpdate>) {
        for update in updates {
            match update {
                SegmentUpdate::Audio { head, pcm } => {
                    if let Some(job) = self
                        .jobs
                        .back_mut()
                        .filter(|job| job.head.sequence == head.sequence)
                    {
                        if let Some(replay) = &mut job.replay {
                            replay.extend(pcm);
                        }
                    } else {
                        self.jobs.push_back(Job {
                            head,
                            end: None,
                            replay: Some(pcm),
                            sent: 0,
                            revision: 1,
                            submitted: Submitted::Unsent,
                        });
                    }
                }
                SegmentUpdate::End { sequence, sample } => {
                    if let Some(job) = self
                        .jobs
                        .back_mut()
                        .filter(|job| job.head.sequence == sequence)
                    {
                        job.end = Some(sample);
                    }
                }
            }
        }
    }

    fn discard(&mut self, job: Job, cursor: u64) {
        let end = job.end.unwrap_or(cursor);
        if let Some(gap) = self
            .gaps
            .back_mut()
            .filter(|gap| gap.sequence + 1 == job.head.sequence)
        {
            gap.sequence = job.head.sequence;
            gap.end_sample = end;
        } else {
            self.gaps.push_back(Gap {
                first_sequence: job.head.sequence,
                sequence: job.head.sequence,
                start_sample: job.head.start,
                end_sample: end,
            });
        }
    }

    fn publish_gaps(
        &mut self,
        emit: &impl Fn(Event) -> Result<(), Failure>,
    ) -> Result<(), Failure> {
        while let Some(gap) = self.gaps.front()
            && self
                .jobs
                .front()
                .is_none_or(|job| job.head.sequence > gap.sequence)
        {
            emit(Event::PilotGap {
                first_sequence: gap.first_sequence,
                sequence: gap.sequence,
                start_sample: gap.start_sample,
                end_sample: gap.end_sample,
            })?;
            self.gaps.pop_front();
        }
        Ok(())
    }

    fn expire(&mut self, cursor: u64, connected: bool) -> bool {
        // Once a chunk ages out of the replay window, keep only metadata for
        // requests that are still valid on the current connection.
        let mut must_rebase = false;
        for job in &mut self.jobs {
            if cursor.saturating_sub(job.head.start) > RETAINED_SAMPLES {
                if job.end.is_some() && !matches!(job.submitted, Submitted::Unsent) {
                    job.replay = None;
                } else if connected {
                    must_rebase = true;
                }
            }
        }
        if !connected {
            while self.jobs.front().is_some_and(|job| {
                self.jobs.len() > MAX_PENDING
                    || cursor.saturating_sub(job.head.start) > RETAINED_SAMPLES
            }) {
                if let Some(job) = self.jobs.pop_front() {
                    self.discard(job, cursor);
                }
            }
        }
        must_rebase || (connected && self.jobs.len() > MAX_PENDING)
    }

    fn replay_after_disconnect(&mut self, cursor: u64) {
        let old = std::mem::take(&mut self.jobs);
        for mut job in old {
            if job.replay.is_none()
                || cursor.saturating_sub(job.head.start) > RETAINED_SAMPLES
                || job.revision >= 4
            {
                self.discard(job, cursor);
            } else {
                if !matches!(job.submitted, Submitted::Unsent) {
                    job.revision += 1;
                }
                job.sent = 0;
                job.submitted = Submitted::Unsent;
                self.jobs.push_back(job);
            }
        }
    }

    fn buffered_ms(&self) -> u64 {
        (self
            .jobs
            .iter()
            .map(|job| {
                job.replay
                    .as_ref()
                    .map_or(0, |pcm| pcm.len().saturating_sub(job.sent))
            })
            .sum::<usize>()
            / 48) as u64
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn stream_pilot(
    socket: Socket,
    settings: ConnectionSettings,
    connected_model: String,
    vocabulary: Arc<RwLock<PilotSettings>>,
    frames: &mut mpsc::Receiver<AudioFrame>,
    capture_stop: &CancellationToken,
    end: &CancellationToken,
    started: Instant,
    emit: &impl Fn(Event) -> Result<(), Failure>,
) -> Result<(), Failure> {
    let mut current = Some(Link::new(socket, connected_model));
    let mut protocol = Protocol::new(&settings);
    let mut backup = None;
    let mut connecting = JoinSet::<Result<Link, ConnectError>>::new();
    let mut queue = PilotQueue::default();
    let mut segmenter = Segmenter::default();
    let mut captions = Captions::default();
    let mut extractor = Extractor::new(&settings);
    let mut closing = None::<Instant>;
    let mut capture_ended = false;
    let mut rotation_boundary = None::<Instant>;
    let mut next_connection = Instant::now();
    let mut retries = 0u32;
    let mut account_pause = None::<Instant>;
    let mut sent_samples = 0u64;
    let mut sent_packets = 0;
    let mut last_queue = None;
    let replay_speed = std::env::var("AGROBRIDGE_REPLAY_SPEED")
        .ok()
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| (1.0..=4.0).contains(value))
        .unwrap_or(2.5);
    loop {
        let mut failure = None;
        let now = Instant::now();
        let wake = protocol
            .pacer
            .next
            .filter(|&deadline| deadline > now && queue.buffered_ms() > 0)
            .unwrap_or(now + Duration::from_millis(100));
        tokio::select! {
            _ = end.cancelled(), if closing.is_none() => {
                closing = Some(Instant::now());
                capture_stop.cancel();
                emit(Event::Stopping)?;
            }
            incoming = frames.recv(), if !capture_ended => {
                if let Some(frame) = incoming {
                    if frame.first_sample != segmenter.cursor() { return Err(Failure::Capture); }
                    let level = frame.level;
                    queue.extend(segmenter.push(frame));
                    emit(Event::Audio { level, sent_samples, sent_packets })?;
                } else if closing.is_some() {
                    capture_ended = true;
                    queue.extend(segmenter.finish());
                    emit(Event::Audio { level: 0.0, sent_samples, sent_packets })?;
                } else {
                    return Err(Failure::Capture);
                }
            }
            incoming = link_event(&mut current), if current.is_some() => {
                match incoming {
                    Some(LinkEvent::AudioWritten(samples)) => {
                        sent_samples += samples;
                        sent_packets += 1;
                        // While capture is active, the next level update will
                        // carry both counters. Flush every trailing write at stop.
                        if capture_ended {
                            emit(Event::Audio { level: 0.0, sent_samples, sent_packets })?;
                        }
                    }
                    Some(LinkEvent::CommitWritten { sequence, written }) => {
                        if let Some(job) = queue.jobs.iter_mut().find(|job| job.head.sequence == sequence) {
                            if matches!(job.submitted, Submitted::Queued) {
                                job.submitted = Submitted::Waiting(written);
                            }
                            emit(Event::PilotTiming {
                                sequence, revision: job.revision, stage: "commitWritten",
                                at_ms: written.saturating_duration_since(started).as_millis() as u64,
                            })?;
                        }
                    }
                    Some(LinkEvent::Rtt(millis)) => {
                        protocol.rtt_ms = millis;
                        emit(Event::TransportRtt { millis })?;
                    }
                    Some(LinkEvent::Provider(event)) => {
                        failure = handle_event(event, &mut protocol, &mut queue, &mut captions, &mut extractor, started, emit)?;
                    }
                    Some(LinkEvent::Failed(error)) => failure = Some((error, None)),
                    None => failure = Some((Failure::Network, None)),
                }
            }
            incoming = link_event(&mut backup), if backup.is_some() => {
                let failure = match incoming {
                    None => Some((Failure::Network, None)),
                    Some(LinkEvent::Failed(error)) => Some((error, None)),
                    Some(LinkEvent::Provider(ServerEvent::Error { error })) => {
                        Some((error.failure(), retry_hint(&error)))
                    }
                    _ => None,
                };
                if let Some((error, hint)) = failure {
                    backup = None;
                    rotation_boundary = None;
                    retries = retries.saturating_add(1);
                    next_connection = future_retry(retries, &error, hint, protocol.limits.until(Instant::now()));
                    if matches!(error, Failure::RateLimit) {
                        account_pause = Some(next_connection);
                    }
                }
            }
            Some(opened) = connecting.join_next(), if !connecting.is_empty() => {
                match opened.map_err(|_| Failure::Network)? {
                    Ok(link) => {
                        backup = Some(link);
                        retries = 0;
                    }
                    Err(error) if terminal(&error.failure) && current.is_none() => return Err(error.failure),
                    Err(error) => {
                        retries = retries.saturating_add(1);
                        next_connection = future_retry(retries, &error.failure, error.retry_after, protocol.limits.until(Instant::now()));
                        if matches!(error.failure, Failure::RateLimit) {
                            account_pause = Some(next_connection);
                        }
                    }
                }
            }
            Some(result) = extractor.tasks.join_next_with_id(), if !extractor.tasks.is_empty() => {
                extractor.finish_task(result, started, emit)?;
            }
            _ = tokio::time::sleep_until(wake.into()) => {}
        }

        let now = Instant::now();
        let cursor = segmenter.cursor();
        extractor.dispatch(now, started, emit)?;
        for source in protocol
            .sources
            .values()
            .filter(|source| now >= source.deadline)
        {
            inquiry::publish(
                (source.span, InquiryStatus::SourceUnavailable, Vec::new()),
                started,
                emit,
            )?;
        }
        protocol.sources.retain(|_, source| now < source.deadline);
        if closing.is_some_and(|at| now.duration_since(at) >= DRAIN_LIMIT) {
            for source in protocol.sources.values() {
                inquiry::publish(
                    (source.span, InquiryStatus::SourceUnavailable, Vec::new()),
                    started,
                    emit,
                )?;
            }
            extractor.abandon(started, emit)?;
            while let Some(job) = queue.jobs.pop_front() {
                queue.discard(job, cursor);
            }
            queue.publish_gaps(emit)?;
            return Ok(());
        }
        if capture_ended
            && queue.jobs.is_empty()
            && protocol.sources.is_empty()
            && !extractor.remaining()
        {
            queue.publish_gaps(emit)?;
            return Ok(());
        }

        if queue.expire(cursor, current.is_some()) && failure.is_none() {
            failure = Some((Failure::ResponseTimeout, None));
        }
        if failure.is_none()
            && queue
                .jobs
                .iter()
                .any(|job| protocol.commit_overdue(job, now))
        {
            failure = Some((Failure::CommitTimeout, None));
        }
        if failure.is_none()
            && protocol
                .active
                .as_ref()
                .is_some_and(|active| now.duration_since(active.requested) > RESPONSE_LIMIT)
        {
            failure = Some((Failure::ResponseTimeout, None));
        }

        let hard_rotation = current
            .as_ref()
            .is_some_and(|link| now.duration_since(link.opened_at) >= HARD_ROTATION);
        if backup.is_some()
            && protocol.writing.is_none()
            && current.is_some()
            && rotation_boundary.is_none()
        {
            rotation_boundary = Some(now);
        }
        let drained_at_boundary = rotation_boundary.is_some()
            && protocol.sources.is_empty()
            && queue
                .jobs
                .iter()
                .all(|job| matches!(job.submitted, Submitted::Unsent));
        let rotation_timed_out =
            rotation_boundary.is_some_and(|at| now.duration_since(at) >= ROTATION_DRAIN);
        if hard_rotation || rotation_timed_out {
            failure = failure.or(Some((Failure::Network, None)));
        }
        if let Some((error, hint)) = failure {
            if terminal(&error) {
                return Err(error);
            }
            emit(Event::TransportIssue {
                code: error.clone(),
                at_ms: millis(started),
            })?;
            current = None;
            retries = retries.saturating_add(1);
            next_connection = future_retry(retries, &error, hint, protocol.limits.until(now));
            if matches!(error, Failure::RateLimit) {
                account_pause = Some(next_connection);
            }
            disconnect(
                &mut protocol,
                &mut queue,
                &mut extractor,
                &mut captions,
                cursor,
                started,
                emit,
            )?;
            emit(Event::Recovery {
                queued_ms: queue.buffered_ms(),
                switching: false,
            })?;
            protocol = Protocol::new(&settings);
            rotation_boundary = None;
        }

        // On an ordinary rotation the old link drains at a segment boundary
        // while capture continues locally. The standby never receives the
        // tail of an utterance already submitted to the old link.
        if (current.is_none() || drained_at_boundary)
            && account_pause.is_none_or(|until| now >= until)
            && let Some(link) = backup.take()
        {
            let model = link.model.clone();
            current = Some(link);
            protocol = Protocol::new(&settings);
            rotation_boundary = None;
            account_pause = None;
            emit(Event::Restored { model })?;
        }
        queue.publish_gaps(emit)?;

        let rotating = current
            .as_ref()
            .is_some_and(|link| now.duration_since(link.opened_at) >= PRECONNECT);
        if (current.is_none() || rotating)
            && !(capture_ended && queue.jobs.is_empty())
            && backup.is_none()
            && connecting.is_empty()
            && now >= next_connection
            && account_pause.is_none_or(|until| now >= until)
        {
            let settings = settings.clone();
            connecting.spawn(async move {
                let (socket, model) = connect(&settings, true).await?;
                Ok(Link::new(socket, model))
            });
            emit(Event::Recovery {
                queued_ms: queue.buffered_ms(),
                switching: rotating,
            })?;
        }

        if let Some(link) = &current {
            let result = drive_link(
                link,
                &mut protocol,
                &mut queue,
                &captions,
                &vocabulary,
                now,
                started,
                replay_speed,
                rotation_boundary.is_some(),
                emit,
            );
            if let Err(error) = result {
                if terminal(&error) {
                    return Err(error);
                }
                emit(Event::TransportIssue {
                    code: error.clone(),
                    at_ms: millis(started),
                })?;
                retries = retries.saturating_add(1);
                next_connection = future_retry(retries, &error, None, protocol.limits.until(now));
                current = None;
                disconnect(
                    &mut protocol,
                    &mut queue,
                    &mut extractor,
                    &mut captions,
                    cursor,
                    started,
                    emit,
                )?;
                protocol = Protocol::new(&settings);
                rotation_boundary = None;
                emit(Event::Recovery {
                    queued_ms: queue.buffered_ms(),
                    switching: false,
                })?;
            }
        }
        let queue_snapshot = (queue.jobs.len(), queue.buffered_ms() / 100);
        if last_queue != Some(queue_snapshot) {
            last_queue = Some(queue_snapshot);
            emit(Event::Queue {
                pending: queue_snapshot.0,
                buffered_ms: queue_snapshot.1 * 100,
            })?;
        }
    }
}

fn disconnect(
    protocol: &mut Protocol,
    queue: &mut PilotQueue,
    extractor: &mut Extractor,
    captions: &mut Captions,
    cursor: u64,
    started: Instant,
    emit: &impl Fn(Event) -> Result<(), Failure>,
) -> Result<(), Failure> {
    let first_pending = queue.jobs.front().map(|job| job.head.sequence);
    if let Some(sequence) = first_pending {
        extractor.invalidate_from(sequence);
        captions.recent.retain(|seq, _| *seq < sequence);
    }
    for source in protocol.sources.values() {
        if first_pending.is_none_or(|sequence| source.span.sequence < sequence) {
            inquiry::publish(
                (source.span, InquiryStatus::SourceUnavailable, Vec::new()),
                started,
                emit,
            )?;
        }
    }
    queue.replay_after_disconnect(cursor);
    Ok(())
}

async fn link_event(link: &mut Option<Link>) -> Option<LinkEvent> {
    link.as_mut()?.events.recv().await
}

#[allow(clippy::too_many_arguments)]
fn drive_link(
    link: &Link,
    protocol: &mut Protocol,
    queue: &mut PilotQueue,
    captions: &Captions,
    settings: &RwLock<PilotSettings>,
    now: Instant,
    started: Instant,
    replay_speed: f64,
    draining: bool,
    emit: &impl Fn(Event) -> Result<(), Failure>,
) -> Result<(), Failure> {
    send_audio(
        link,
        protocol,
        queue,
        now,
        replay_speed,
        draining,
        started,
        emit,
    )?;
    // Responses and audio are independent. A committed item can generate
    // while subsequent packets continue to enter the server input buffer.
    if protocol.active.is_none()
        && protocol.limits.until(now).is_none()
        && let Some(job) = queue.jobs.front()
        && (matches!(job.submitted, Submitted::Committed(_)) || protocol.sole_input(job))
    {
        let prior_source = captions.context(job);
        let (version, guidance, entries, characters, tokens) = {
            let vocabulary = settings.read().map_err(|_| Failure::Configuration)?;
            let (guidance, entries, characters, tokens) = vocabulary.guidance(prior_source);
            (
                vocabulary.version.clone(),
                guidance,
                entries,
                characters,
                tokens,
            )
        };
        let sequence = job.head.sequence;
        let mut instructions = format!("{PILOT_INSTRUCTIONS}\n{guidance}");
        if !prior_source.is_empty() {
            instructions.push_str("Previous turn (unverified): ");
            instructions.push_str(&json!(prior_source).to_string());
        }
        if job.head.overlap > 0 {
            instructions.push_str(
                "\nThe start may repeat the previous fragment. Preserve explicit corrections.",
            );
        }
        let mut request = json!({
            "type": "response.create",
            "response": {
                "conversation": "none",
                "metadata": {"sequence": sequence.to_string()},
                "output_modalities": ["text"],
                "instructions": instructions
            }
        });
        if let Submitted::Committed(id) = &job.submitted {
            request["response"]["input"] = json!([{"type": "item_reference", "id": id}]);
        }
        if link.enqueue(Command::Control(request))? {
            protocol.active = Some(ResponseInFlight {
                sequence,
                id: None,
                requested: now,
                draft: String::new(),
            });
            emit(Event::Vocabulary {
                version,
                entries,
                characters,
                tokens,
            })?;
            emit(Event::Requested {
                sequence,
                at_ms: millis(started),
                vad_start_ms: Some(job.head.start / 24),
                vad_end_ms: job.end.map(|end| end / 24),
            })?;
        }
    }

    protocol.cleanup.advance(link, &protocol.sources, now)
}

// Live frames are already clocked by capture. Pace only the maximum catch-up
// rate, including replayed audio and the initial pre-roll. Never delay commit
// behind a full frame timer once the tail is in the ordered writer queue.
#[allow(clippy::too_many_arguments)]
fn send_audio(
    link: &Link,
    protocol: &mut Protocol,
    queue: &mut PilotQueue,
    now: Instant,
    replay_speed: f64,
    draining: bool,
    started: Instant,
    emit: &impl Fn(Event) -> Result<(), Failure>,
) -> Result<(), Failure> {
    if draining && protocol.writing.is_none() {
        return Ok(());
    }
    let Some(job) = queue
        .jobs
        .iter_mut()
        .find(|job| matches!(job.submitted, Submitted::Unsent))
    else {
        return Ok(());
    };
    let Some(pcm) = &job.replay else {
        return Ok(());
    };
    let sequence = job.head.sequence;
    if protocol.writing.is_some_and(|writing| writing != sequence) {
        return Err(Failure::Translation);
    }
    if job.sent < pcm.len() && protocol.pacer.ready(now) {
        let end = (job.sent + FRAME_SAMPLES * 2).min(pcm.len());
        if link.enqueue(Command::Audio(pcm[job.sent..end].to_vec()))? {
            protocol.pacer.sent(now, end - job.sent, replay_speed);
            job.sent = end;
            protocol.writing = Some(sequence);
        }
    }
    if job.sent == pcm.len() && job.end.is_some() && link.enqueue(Command::Commit(sequence))? {
        job.submitted = Submitted::Queued;
        protocol.acknowledgements.push_back(sequence);
        protocol.writing = None;
        emit(job.timing("commitQueued", started))?;
    }
    Ok(())
}

type Recovery = Option<(Failure, Option<Duration>)>;

fn handle_event(
    event: ServerEvent,
    protocol: &mut Protocol,
    queue: &mut PilotQueue,
    captions: &mut Captions,
    extractor: &mut Extractor,
    started: Instant,
    emit: &impl Fn(Event) -> Result<(), Failure>,
) -> Result<Recovery, Failure> {
    match event {
        ServerEvent::Committed { item_id } if !protocol.seen_items.contains(&item_id) => {
            let Some(sequence) = protocol.acknowledgements.pop_front() else {
                return Ok(Some((Failure::Translation, None)));
            };
            let Some(job) = queue
                .jobs
                .iter_mut()
                .find(|job| job.head.sequence == sequence)
            else {
                return Ok(Some((Failure::Translation, None)));
            };
            protocol.seen_items.push_back(item_id.clone());
            if protocol.seen_items.len() > 64 {
                protocol.seen_items.pop_front();
            }
            let span = SourceSpan {
                sequence,
                revision: job.revision,
                start_sample: job.head.start,
                end_sample: job.end.unwrap_or(job.head.start),
            };
            protocol.sources.insert(
                item_id.clone(),
                PendingSource {
                    span,
                    deadline: Instant::now() + SOURCE_WAIT,
                },
            );
            job.submitted = Submitted::Committed(item_id);
            emit(job.timing("commitAccepted", started))?;
        }
        ServerEvent::Transcribed {
            item_id,
            transcript,
            logprobs,
            usage,
        } => {
            emit(Event::service_usage("transcription", &usage))?;
            if let Some(source) = protocol.sources.remove(&item_id) {
                let span = source.span;
                if transcript.trim().is_empty() || transcript.len() > 4_096 {
                    inquiry::publish(
                        (span, InquiryStatus::SourceUnavailable, Vec::new()),
                        started,
                        emit,
                    )?;
                    return Ok(None);
                }
                emit(Event::SourceTranscript {
                    sequence: span.sequence,
                    revision: span.revision,
                    text: transcript.clone(),
                    at_ms: millis(started),
                })?;
                captions.remember_source(span, &transcript);
                let tokens = logprobs.unwrap_or_default();
                if let Some(fields) = inquiry::literal_result(&transcript, span, &tokens) {
                    inquiry::publish((span, InquiryStatus::Completed, fields), started, emit)?;
                } else if let Some(status) = extractor.enqueue(item_id, span, transcript, tokens) {
                    inquiry::publish((span, status, Vec::new()), started, emit)?;
                }
            }
        }
        ServerEvent::TranscriptionFailed { item_id } => {
            if let Some(source) = protocol.sources.remove(&item_id) {
                inquiry::publish(
                    (source.span, InquiryStatus::SourceUnavailable, Vec::new()),
                    started,
                    emit,
                )?;
            }
        }
        ServerEvent::ResponseCreated { response } => {
            if let Some(active) = &mut protocol.active
                && active.id.is_none()
                && response
                    .metadata
                    .as_ref()
                    .and_then(|metadata| metadata.get("sequence"))
                    .and_then(|id| id.parse::<u64>().ok())
                    == Some(active.sequence)
            {
                active.id = Some(response.id);
                if let Some(job) = queue.jobs.front() {
                    emit(job.timing("responseCreated", started))?;
                }
            }
        }
        ServerEvent::Delta { response_id, delta } => {
            if let Some(active) = &mut protocol.active
                && active.id.as_ref() == Some(&response_id)
                && let Some(job) = queue
                    .jobs
                    .front()
                    .filter(|job| job.head.sequence == active.sequence)
            {
                active.draft.push_str(&delta);
                let subtitle = translated_subtitle(&active.draft);
                if !subtitle.is_empty() {
                    emit(caption_event(job, subtitle, false, started))?;
                }
            }
        }
        ServerEvent::Done { response } => {
            if protocol
                .active
                .as_ref()
                .and_then(|active| active.id.as_ref())
                != Some(&response.id)
            {
                return Ok(None);
            }
            crate::realtime::emit_usage(&response.usage, emit)?;
            if response.status.as_deref() != Some("completed") {
                let limit_code = response.status_details["error"]["code"].as_str()
                    == Some("rate_limit_exceeded");
                let error = if limit_code {
                    Failure::RateLimit
                } else {
                    Failure::Translation
                };
                return Ok(Some((error, None)));
            }
            let active = protocol.active.take().ok_or(Failure::Translation)?;
            if !queue
                .jobs
                .front()
                .is_some_and(|job| matches!(job.submitted, Submitted::Committed(_)))
            {
                return Ok(Some((Failure::Translation, None)));
            }
            let job = queue
                .jobs
                .pop_front()
                .filter(|job| job.head.sequence == active.sequence)
                .ok_or(Failure::Translation)?;
            let text: String = response
                .output
                .iter()
                .filter_map(|item| item["content"].as_array())
                .flatten()
                .filter(|part| part["type"] == "output_text")
                .filter_map(|part| part["text"].as_str())
                .collect();
            let subtitle = final_subtitle(if text.trim().is_empty() {
                &active.draft
            } else {
                &text
            });
            let subtitle = if job.head.overlap == 0 {
                subtitle
            } else {
                trim_chinese_overlap(&captions.previous_chinese, &subtitle)
            };
            if let Submitted::Committed(id) = &job.submitted {
                protocol.cleanup.finished.push_back(id.clone());
            }
            queue.publish_gaps(emit)?;
            let subtitle = if subtitle.is_empty() {
                // Preserve the segment and its independent source for review.
                "[听不清]".to_owned()
            } else {
                captions.previous_chinese.clone_from(&subtitle);
                subtitle
            };
            emit(caption_event(&job, subtitle, true, started))?;
        }
        ServerEvent::ItemDeleted { item_id } => protocol.cleanup.confirm(&item_id),
        ServerEvent::RateLimits { rate_limits } => {
            protocol.limits.update(rate_limits, Instant::now())
        }
        ServerEvent::Error { error }
            if !protocol.cleanup.reply_to_error(&error, Instant::now()) =>
        {
            return Ok(Some((error.failure(), retry_hint(&error))));
        }
        _ => {}
    }
    Ok(None)
}

impl Captions {
    fn remember_source(&mut self, span: SourceSpan, text: &str) {
        // Order by audio sequence, not the order of ASR completion. Keep a
        // short tail: no generated Chinese, old topic, or future turn can
        // supply business facts to an earlier job during recovery.
        let mut tail: Vec<_> = text.chars().rev().take(160).collect();
        tail.reverse();
        self.recent
            .insert(span.sequence, (span.end_sample, tail.into_iter().collect()));
        while self.recent.len() > 6 {
            self.recent.pop_first();
        }
    }

    fn context(&self, job: &Job) -> &str {
        self.recent
            .get(&job.head.sequence.saturating_sub(1))
            .filter(|(end, _)| job.head.start.saturating_sub(*end) <= 4 * SAMPLE_RATE as u64)
            .map_or("", |(_, text)| text.as_str())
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

fn retry_hint(error: &ApiError) -> Option<Duration> {
    error
        .retry_after_ms
        .map(|value| safe_delay(value as f64 / 1000.0))
}

fn future_retry(
    attempts: u32,
    error: &Failure,
    header: Option<Duration>,
    rate_reset: Option<Instant>,
) -> Instant {
    let now = Instant::now();
    let backoff = Duration::from_millis(500 * 2u64.pow(attempts.saturating_sub(1).min(4)));
    let hinted = header.map(|time| safe_delay(time.as_secs_f64()));
    if matches!(error, Failure::RateLimit) {
        let reset_delay = rate_reset.map(|at| at.saturating_duration_since(now));
        return now
            + hinted
                .into_iter()
                .chain(reset_delay)
                .max()
                .unwrap_or(backoff.max(Duration::from_secs(3)));
    }
    now + hinted.unwrap_or(backoff).max(backoff)
}

fn caption_event(job: &Job, text: String, final_text: bool, started: Instant) -> Event {
    Event::PilotCaption {
        sequence: job.head.sequence,
        revision: job.revision,
        start_sample: job.head.start,
        end_sample: job.end.unwrap_or(job.head.start),
        text,
        final_text,
        at_ms: millis(started),
    }
}

#[cfg(test)]
mod endurance;
#[cfg(test)]
mod latency;

#[cfg(test)]
mod resilience;

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::STANDARD};
    use futures_util::StreamExt;
    use serde_json::Value;
    use std::sync::Mutex;
    use tokio::net::{TcpListener, TcpStream};
    use tokio::time::timeout;
    use tokio_tungstenite::{WebSocketStream, accept_async, connect_async};

    #[test]
    fn replay_pacing_and_server_limits_do_not_allow_a_burst() {
        let now = Instant::now();
        let mut pacer = AudioPacer::default();
        pacer.sent(now, 3_840, 2.5);
        assert!(!pacer.ready(now + Duration::from_millis(31)));
        assert!(pacer.ready(now + Duration::from_millis(32)));
        pacer.sent(now, 3_840, 1.0);
        assert!(!pacer.ready(now + Duration::from_millis(79)));
        assert!(pacer.ready(now + Duration::from_millis(80)));

        let mut limits = Limits::default();
        limits.update(
            vec![RateLimit {
                name: "tokens".into(),
                remaining: Some(0),
                reset_seconds: Some(12.0),
            }],
            now,
        );
        let reset = limits.until(now).unwrap();
        assert_eq!(reset.duration_since(now), Duration::from_secs(12));
        let retry = future_retry(
            1,
            &Failure::RateLimit,
            Some(Duration::from_secs(18)),
            Some(reset),
        );
        assert!(retry >= now + Duration::from_secs(18));
        limits.update(
            vec![RateLimit {
                name: "tokens".into(),
                remaining: Some(42),
                reset_seconds: Some(9.0),
            }],
            now,
        );
        assert!(limits.until(now).is_none());
    }

    #[test]
    fn drops_only_unreplayable_audio_and_waits_for_ack_to_remove_history() {
        let mut queue = PilotQueue::default();
        for sequence in 1..=2 {
            let start = (sequence - 1) * 10 * SAMPLE_RATE as u64;
            queue.extend(vec![
                SegmentUpdate::Audio {
                    head: SegmentHead {
                        sequence,
                        start,
                        overlap: 0,
                    },
                    pcm: vec![0; 3840],
                },
                SegmentUpdate::End {
                    sequence,
                    sample: start + 1920,
                },
            ]);
        }
        queue.jobs[1].submitted = Submitted::Committed("recent".into());
        queue.replay_after_disconnect(16 * SAMPLE_RATE as u64);
        assert_eq!(queue.gaps[0].sequence, 1);
        assert_eq!(queue.jobs[0].head.sequence, 2);
        assert_eq!(queue.jobs[0].revision, 2);
        assert_eq!(queue.jobs[0].sent, 0);

        let mut cleanup = HistoryCleanup {
            finished: VecDeque::from_iter(["old".into(), "b".into(), "c".into()]),
            pending: Some(PendingDelete {
                id: "old".into(),
                event_id: "delete-1".into(),
                deadline: Instant::now(),
            }),
            ..HistoryCleanup::default()
        };
        cleanup.confirm("unrelated");
        assert_eq!(cleanup.finished.len(), 3);
        assert!(cleanup.pending.is_some());
        cleanup.confirm("old");
        assert_eq!(cleanup.finished.len(), 2);
        assert!(cleanup.pending.is_none());
    }

    async fn done(socket: &mut WebSocketStream<TcpStream>, id: &str, text: &str) {
        crate::realtime::send(socket, &json!({"type":"response.done","response":{
            "id":id,"status":"completed","output":[{"content":[{"type":"output_text","text":text}]}],
        }})).await.unwrap();
    }

    #[tokio::test]
    async fn uploads_the_next_utterance_while_the_first_response_is_streaming() {
        timeout(Duration::from_secs(10), async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let end = CancellationToken::new();
            let provider_end = end.clone();
            let peer = tokio::spawn(async move {
                let (tcp, _) = listener.accept().await.unwrap();
                let mut socket = accept_async(tcp).await.unwrap();
                let mut commits = 0;
                let mut responses = 0;
                let mut first_responding = false;
                let mut uploaded_while_responding = false;
                let mut audio_before_commit = Vec::new();
                while let Some(Ok(message)) = socket.next().await {
                    if !message.is_text() {
                        continue;
                    }
                    let wire: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
                    match wire["type"].as_str().unwrap() {
                        "input_audio_buffer.append" => {
                            let bytes = STANDARD.decode(wire["audio"].as_str().unwrap()).unwrap();
                            assert!(bytes.len() <= FRAME_SAMPLES * 2);
                            if commits == 0 {
                                audio_before_commit.push(bytes.len());
                            }
                            if first_responding {
                                uploaded_while_responding = true;
                                first_responding = false;
                                done(&mut socket, "r1", "第一句。").await;
                            }
                        }
                        "input_audio_buffer.commit" => {
                            commits += 1;
                            crate::realtime::send(&mut socket, &json!({
                                "type":"input_audio_buffer.committed","item_id":format!("item-{commits}"),
                            })).await.unwrap();
                        }
                        "response.create" => {
                            responses += 1;
                            assert_eq!(wire["response"]["metadata"]["sequence"], responses.to_string());
                            assert_eq!(wire["response"]["input"][0]["id"], format!("item-{responses}"));
                            crate::realtime::send(&mut socket, &json!({
                                "type":"conversation.item.input_audio_transcription.failed",
                                "item_id":format!("item-{responses}"),
                            })).await.unwrap();
                            let id = format!("r{responses}");
                            crate::realtime::send(&mut socket, &json!({
                                "type":"response.created","response":{
                                    "id":id,"metadata":{"sequence":responses.to_string()}
                                },
                            })).await.unwrap();
                            if responses == 1 {
                                first_responding = true;
                                crate::realtime::send(&mut socket, &json!({
                                    "type":"response.output_text.delta","response_id":id,"delta":"第一",
                                })).await.unwrap();
                            } else {
                                done(&mut socket, &id, "第二句。").await;
                                assert!(uploaded_while_responding);
                                assert!(audio_before_commit.len() > 4);
                                provider_end.cancel();
                            }
                        }
                        other => panic!("unexpected request {other}"),
                    }
                }
            });
            let (socket, _) = connect_async(format!("ws://{address}")).await.unwrap();
            let (tx, mut rx) = mpsc::channel(25);
            let stop = CancellationToken::new();
            let captures = stop.clone();
            let capture = tokio::spawn(async move {
                let mut sample = 0;
                for (level, count) in [(1000i16, 9), (0, 4), (1200, 9), (0, 4)] {
                    for _ in 0..count {
                        let pcm = std::iter::repeat_n(level, FRAME_SAMPLES).flat_map(i16::to_le_bytes).collect();
                        tx.send(AudioFrame { first_sample: sample, pcm, level: 0.1 }).await.unwrap();
                        sample += FRAME_SAMPLES as u64;
                    }
                }
                captures.cancelled().await;
            });
            let events = Mutex::new(Vec::new());
            stream_pilot(socket, ConnectionSettings {
                model: "simulated".into(), credential: String::new(), gateway: Some("wss://test.invalid/realtime".into()),
            }, "simulated".into(), Arc::new(RwLock::new(PilotSettings::default())), &mut rx, &stop, &end,
                Instant::now(), &|event| { events.lock().unwrap().push(event); Ok(()) }).await.unwrap();
            capture.await.unwrap();
            peer.await.unwrap();
            let text: Vec<_> = events.into_inner().unwrap().into_iter().filter_map(|event| match event {
                Event::PilotCaption { text, final_text, .. } => Some((text, final_text)),
                _ => None,
            }).collect();
            assert_eq!(text, [("第一".into(), false), ("第一句。".into(), true), ("第二句。".into(), true)]);
        }).await.unwrap();
    }
}
