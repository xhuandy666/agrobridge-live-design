use std::collections::VecDeque;

use crate::capture::{AudioFrame, FRAME_SAMPLES, SAMPLE_RATE};

const WINDOW: usize = SAMPLE_RATE / 50;
const PRE_ROLL: usize = SAMPLE_RATE * 120 / 1000;
const NATURAL_PAUSE: usize = SAMPLE_RATE * 300 / 1000;
const QUIET_PAUSE: usize = SAMPLE_RATE * 220 / 1000;
const LOW_VALLEY: usize = SAMPLE_RATE * 120 / 1000;
const MIN_SPEECH: usize = SAMPLE_RATE / 10;
const SOFT_LIMIT: usize = SAMPLE_RATE * 7;
const HARD_LIMIT: usize = SAMPLE_RATE * 12;
const OVERLAP: usize = SAMPLE_RATE / 4;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct SegmentHead {
    pub sequence: u64,
    pub start: u64,
    pub overlap: usize,
}

pub(crate) enum SegmentUpdate {
    Audio { head: SegmentHead, pcm: Vec<u8> },
    End { sequence: u64, sample: u64 },
}

#[derive(Default)]
pub(crate) struct Segmenter {
    cursor: u64,
    window: Vec<i16>,
    active: Option<Active>,
    lead: VecDeque<i16>,
    overlap: VecDeque<i16>,
    overlap_end: Option<u64>,
    next_sequence: u64,
}

struct Active {
    head: SegmentHead,
    pending: VecDeque<i16>,
    tail: VecDeque<i16>,
    duration: usize,
    silence: usize,
    quiet: usize,
    valley: usize,
    voiced: usize,
}

impl Active {
    fn queue_audio(&mut self, updates: &mut Vec<SegmentUpdate>, flush: bool) {
        if self.voiced < MIN_SPEECH {
            return;
        }
        while self.pending.len() >= FRAME_SAMPLES || (flush && !self.pending.is_empty()) {
            let count = self.pending.len().min(FRAME_SAMPLES);
            let pcm = self
                .pending
                .drain(..count)
                .flat_map(i16::to_le_bytes)
                .collect();
            updates.push(SegmentUpdate::Audio {
                head: self.head,
                pcm,
            });
        }
    }
}

impl Segmenter {
    pub fn cursor(&self) -> u64 {
        self.cursor
    }

    pub fn push(&mut self, frame: AudioFrame) -> Vec<SegmentUpdate> {
        debug_assert_eq!(self.cursor, frame.first_sample);
        let mut updates = Vec::new();
        for sample in frame.pcm.as_chunks::<2>().0 {
            self.cursor += 1;
            self.window.push(i16::from_le_bytes(*sample));
            if self.window.len() == WINDOW {
                self.consume_window(&mut updates);
            }
        }
        updates
    }

    fn consume_window(&mut self, updates: &mut Vec<SegmentUpdate>) {
        let count = self.window.len();
        let square_mean = self
            .window
            .iter()
            .map(|&sample| f64::from(sample).powi(2))
            .sum::<f64>()
            / count as f64;
        let rms = square_mean.sqrt() / 32768.0;
        if rms >= 0.008 && self.active.is_none() {
            let prefix = if self.overlap.is_empty() {
                std::mem::take(&mut self.lead)
            } else {
                self.lead.clear();
                std::mem::take(&mut self.overlap)
            };
            let start = self.cursor.saturating_sub((count + prefix.len()) as u64);
            let overlap = self.overlap_end.take().map_or(0, |end| {
                end.saturating_sub(start).min(prefix.len() as u64) as usize
            });
            self.active = Some(Active {
                head: SegmentHead {
                    sequence: self.next_sequence + 1,
                    start,
                    overlap,
                },
                tail: prefix.clone(),
                pending: prefix,
                duration: 0,
                silence: 0,
                quiet: 0,
                valley: 0,
                voiced: 0,
            });
        }
        let Some(active) = &mut self.active else {
            if self.overlap_end.is_some() {
                self.overlap.extend(&self.window);
                prune(&mut self.overlap, OVERLAP);
                if self
                    .overlap_end
                    .is_some_and(|end| self.cursor.saturating_sub(end) >= OVERLAP as u64)
                {
                    self.overlap.clear();
                    self.overlap_end = None;
                }
            }
            self.lead.extend(self.window.drain(..));
            prune(&mut self.lead, PRE_ROLL);
            return;
        };
        active.tail.extend(&self.window);
        prune(&mut active.tail, OVERLAP);
        active.pending.extend(self.window.drain(..));
        active.duration += count;
        if rms >= 0.008 {
            active.voiced += count;
            active.silence = 0;
        } else {
            active.silence += count;
        }
        // Accelerate only near-digital silence after sustained speech. A
        // soft consonant, room tone or short answer keeps the full hangover.
        active.quiet = if rms <= 0.001 {
            active.quiet + count
        } else {
            0
        };
        active.valley = if rms < 0.015 {
            active.valley + count
        } else {
            0
        };
        if active.duration >= HARD_LIMIT
            || (active.duration >= SOFT_LIMIT && active.valley >= LOW_VALLEY)
        {
            self.cut(true, updates);
        } else if active.silence >= NATURAL_PAUSE
            || (active.quiet >= QUIET_PAUSE && active.voiced >= SAMPLE_RATE / 2)
        {
            self.cut(false, updates);
        } else {
            active.queue_audio(updates, false);
        }
    }

    pub fn finish(&mut self) -> Vec<SegmentUpdate> {
        let mut updates = Vec::new();
        if !self.window.is_empty() {
            self.consume_window(&mut updates);
        }
        self.cut(false, &mut updates);
        updates
    }

    fn cut(&mut self, preserve_overlap: bool, updates: &mut Vec<SegmentUpdate>) {
        let Some(mut active) = self.active.take() else {
            return;
        };
        if active.voiced < MIN_SPEECH {
            return;
        }
        active.queue_audio(updates, true);
        if preserve_overlap {
            self.overlap_end = Some(self.cursor);
            self.overlap = active.tail;
        }
        self.next_sequence = active.head.sequence;
        updates.push(SegmentUpdate::End {
            sequence: active.head.sequence,
            sample: self.cursor,
        });
    }
}

fn prune<T>(buffer: &mut VecDeque<T>, limit: usize) {
    if buffer.len() > limit {
        buffer.drain(..buffer.len() - limit);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feed(engine: &mut Segmenter, sample: i16, milliseconds: usize) -> Vec<SegmentUpdate> {
        engine.push(AudioFrame {
            first_sample: engine.cursor(),
            pcm: std::iter::repeat_n(sample, SAMPLE_RATE * milliseconds / 1000)
                .flat_map(i16::to_le_bytes)
                .collect(),
            level: 0.0,
        })
    }

    fn ends(updates: &[SegmentUpdate]) -> Vec<(u64, u64)> {
        updates
            .iter()
            .filter_map(|event| match event {
                SegmentUpdate::End { sequence, sample } => Some((*sequence, *sample)),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn sends_audio_before_a_pause_and_drains_the_partial_tail() {
        let mut engine = Segmenter::default();
        assert!(feed(&mut engine, 0, 500).is_empty());
        let audio = feed(&mut engine, 1000, 2000);
        assert!(
            audio
                .iter()
                .all(|event| matches!(event, SegmentUpdate::Audio { head, pcm }
            if head.sequence == 1 && head.overlap == 0 && pcm.len() == FRAME_SAMPLES * 2))
        );
        assert!(!audio.is_empty());
        assert_eq!(ends(&feed(&mut engine, 0, 300)), [(1, 2720 * 24)]);
        assert!(ends(&feed(&mut engine, 1200, 1105)).is_empty());
        let tail = engine.finish();
        assert_eq!(ends(&tail), [(2, engine.cursor())]);
        assert!(
            matches!(&tail[0], SegmentUpdate::Audio { pcm, .. } if pcm.len() < FRAME_SAMPLES * 2)
        );
    }

    #[test]
    fn protects_interior_pauses_soft_tails_and_short_answers() {
        let mut engine = Segmenter::default();
        feed(&mut engine, 2_000, 800);
        assert!(ends(&feed(&mut engine, 0, 200)).is_empty());
        assert!(ends(&feed(&mut engine, 2_000, 300)).is_empty());
        assert!(ends(&feed(&mut engine, 180, 280)).is_empty());
        assert_eq!(ends(&feed(&mut engine, 180, 20)), [(1, 1_600 * 24)]);
        feed(&mut engine, 1_500, 140);
        assert!(ends(&feed(&mut engine, 0, 260)).is_empty());
        assert_eq!(ends(&feed(&mut engine, 0, 40)), [(2, 2_040 * 24)]);
    }

    #[test]
    fn soft_limit_uses_a_valley_and_hard_limit_keeps_bounded_overlap() {
        let mut soft = Segmenter::default();
        assert!(ends(&feed(&mut soft, 1500, 6900)).is_empty());
        assert_eq!(ends(&feed(&mut soft, 0, 120)), [(1, 7020 * 24)]);
        let mut hard = Segmenter::default();
        assert!(ends(&feed(&mut hard, 1500, 11_980)).is_empty());
        assert_eq!(ends(&feed(&mut hard, 1500, 20)), [(1, 12_000 * 24)]);
        let audio = feed(&mut hard, 1500, 1000);
        let Some(SegmentUpdate::Audio { head, .. }) = audio.first() else {
            panic!("expected early audio");
        };
        assert_eq!(head.overlap, 6000);
        assert_eq!(head.start, 12_000 * 24 - 6000);
        assert_eq!(ends(&hard.finish()), [(2, 13_000 * 24)]);
    }
}
