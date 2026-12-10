use std::collections::VecDeque;

use crate::capture::{AudioFrame, SAMPLE_RATE};

const WINDOW: usize = SAMPLE_RATE / 50;
const PRE_ROLL: usize = SAMPLE_RATE * 120 / 1000;
const NATURAL_PAUSE: usize = SAMPLE_RATE * 300 / 1000;
const LOW_VALLEY: usize = SAMPLE_RATE * 120 / 1000;
const MIN_SPEECH: usize = SAMPLE_RATE * 80 / 1000;
const SOFT_LIMIT: usize = SAMPLE_RATE * 7;
const HARD_LIMIT: usize = SAMPLE_RATE * 12;
const OVERLAP: usize = SAMPLE_RATE / 4;

pub(crate) struct Segment {
    pub sequence: u64,
    pub start: u64,
    pub end: u64,
    pub overlap: usize,
    pub pcm: Vec<u8>,
}

#[derive(Default)]
pub(crate) struct Segmenter {
    cursor: u64,
    window: Vec<i16>,
    active: Option<Active>,
    lead: VecDeque<i16>,
    overlap: Vec<i16>,
    overlap_silence: usize,
    next_sequence: u64,
}

struct Active {
    start: u64,
    overlap: usize,
    prefix: usize,
    samples: Vec<i16>,
    silence: usize,
    valley: usize,
    voiced: usize,
}

impl Segmenter {
    pub fn cursor(&self) -> u64 {
        self.cursor
    }

    pub fn push(&mut self, frame: AudioFrame) -> Vec<Segment> {
        debug_assert_eq!(self.cursor, frame.first_sample);
        let mut completed = Vec::new();
        for sample in frame.pcm.as_chunks::<2>().0 {
            self.cursor += 1;
            self.window.push(i16::from_le_bytes(*sample));
            if self.window.len() == WINDOW
                && let Some(segment) = self.consume_window()
            {
                completed.push(segment);
            }
        }
        completed
    }

    fn consume_window(&mut self) -> Option<Segment> {
        let count = self.window.len();
        let square_mean = self
            .window
            .iter()
            .map(|&sample| f64::from(sample).powi(2))
            .sum::<f64>()
            / count as f64;
        let rms = square_mean.sqrt() / 32768.0;
        if rms >= 0.008 && self.active.is_none() {
            let overlap = self.overlap.len();
            let prefix = if self.overlap.is_empty() {
                self.lead.drain(..).collect()
            } else {
                self.lead.clear();
                std::mem::take(&mut self.overlap)
            };
            self.active = Some(Active {
                start: self.cursor.saturating_sub((count + prefix.len()) as u64),
                overlap,
                prefix: prefix.len(),
                samples: prefix,
                silence: 0,
                valley: 0,
                voiced: 0,
            });
        }
        let Some(active) = &mut self.active else {
            if !self.overlap.is_empty() {
                self.overlap.append(&mut self.window);
                let count = self.overlap.len() - OVERLAP;
                self.overlap.drain(..count);
                self.overlap_silence += WINDOW;
                if self.overlap_silence >= OVERLAP {
                    self.overlap.clear();
                }
                return None;
            }
            self.lead.extend(self.window.drain(..));
            if self.lead.len() > PRE_ROLL {
                self.lead.drain(..self.lead.len() - PRE_ROLL);
            }
            return None;
        };
        active.samples.append(&mut self.window);
        if rms >= 0.008 {
            active.voiced += count;
            active.silence = 0;
        } else {
            active.silence += count;
        }
        active.valley = if rms < 0.015 {
            active.valley + count
        } else {
            0
        };
        let duration = active.samples.len() - active.prefix;
        if duration >= HARD_LIMIT || (duration >= SOFT_LIMIT && active.valley >= LOW_VALLEY) {
            return self.cut(true);
        }
        if active.silence >= NATURAL_PAUSE {
            return self.cut(false);
        }
        None
    }

    pub fn finish(&mut self) -> Vec<Segment> {
        let mut completed = Vec::new();
        if !self.window.is_empty()
            && let Some(segment) = self.consume_window()
        {
            completed.push(segment);
        }
        if let Some(segment) = self.cut(false) {
            completed.push(segment);
        }
        completed
    }

    fn cut(&mut self, preserve_overlap: bool) -> Option<Segment> {
        let active = self.active.take()?;
        if active.voiced < MIN_SPEECH {
            return None;
        }
        if preserve_overlap {
            self.overlap_silence = 0;
            self.overlap
                .extend_from_slice(&active.samples[active.samples.len().saturating_sub(OVERLAP)..]);
        }
        self.next_sequence += 1;
        Some(Segment {
            sequence: self.next_sequence,
            start: active.start,
            end: self.cursor,
            overlap: active.overlap,
            pcm: active
                .samples
                .into_iter()
                .flat_map(i16::to_le_bytes)
                .collect(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feed(engine: &mut Segmenter, sample: i16, milliseconds: usize) -> Vec<Segment> {
        engine.push(AudioFrame {
            first_sample: engine.cursor(),
            pcm: std::iter::repeat_n(sample, SAMPLE_RATE * milliseconds / 1000)
                .flat_map(i16::to_le_bytes)
                .collect(),
            level: 0.0,
        })
    }

    #[test]
    fn natural_pause_preserves_two_utterances_and_the_stop_tail() {
        let mut engine = Segmenter::default();
        assert!(feed(&mut engine, 0, 500).is_empty());
        assert!(feed(&mut engine, 1000, 2000).is_empty());
        let first = feed(&mut engine, 0, 300);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].overlap, 0);
        assert_eq!(first[0].sequence, 1);
        assert!(feed(&mut engine, 1200, 1100).is_empty());
        let tail = engine.finish();
        assert_eq!(tail.len(), 1);
        assert_eq!(tail[0].sequence, 2);
        assert_eq!(tail[0].end, engine.cursor());
    }

    #[test]
    fn soft_limit_uses_a_valley_and_hard_limit_keeps_bounded_overlap() {
        let mut soft = Segmenter::default();
        assert!(feed(&mut soft, 1500, 6900).is_empty());
        let valley = feed(&mut soft, 0, 120);
        assert_eq!(valley.len(), 1);
        assert_eq!(valley[0].end, 7020 * 24);
        let mut hard = Segmenter::default();
        assert!(feed(&mut hard, 1500, 11_980).is_empty());
        let cut = feed(&mut hard, 1500, 20);
        assert_eq!(cut[0].end, 12_000 * 24);
        assert!(feed(&mut hard, 1500, 1000).is_empty());
        let next = hard.finish();
        assert_eq!(next[0].overlap, 6000);
        assert_eq!(next[0].start, cut[0].end - 6000);
        assert_eq!(next[0].pcm.len() as u64 / 2, next[0].end - next[0].start);
    }
}
