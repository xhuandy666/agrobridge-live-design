use std::{
    collections::{HashMap, VecDeque},
    time::{Duration, Instant},
};

use reqwest::{Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::task::{AbortHandle, Id, JoinError, JoinSet};

use crate::{
    Event, Failure,
    dialogue::{FieldKind, InquiryField, parse_scale},
    realtime::{ConnectionSettings, configure_tls, millis},
};

mod grounding;

pub(crate) fn literal_result(
    text: &str,
    span: SourceSpan,
    tokens: &[Token],
) -> Option<Vec<InquiryField>> {
    if grounding::social_only(text) {
        return Some(Vec::new());
    }
    grounding::identifier(text, span, tokens).map(|field| vec![field])
}

pub(crate) const TRANSCRIPTION: &str = include_str!("../../../shared/input-transcription.json");
pub(crate) const SOURCE_WAIT: Duration = Duration::from_secs(8);
const RESPONSE_LIMIT: usize = 48 * 1024;
const EXTRACT_LIMIT: Duration = Duration::from_secs(7);
const CONCURRENT: usize = 3;
const MAX_QUEUED: usize = 12;
pub(crate) const REQUEST_TEMPLATE: &str = include_str!("../../../shared/inquiry-extraction.json");

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Polarity {
    #[default]
    Affirmative,
    Negative,
    Ambiguous,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceLocation {
    pub sequence: u64,
    pub revision: u32,
    pub start_sample: u64,
    pub end_sample: u64,
    pub start_byte: usize,
    pub end_byte: usize,
}

#[derive(Clone, Copy)]
pub(crate) struct SourceSpan {
    pub sequence: u64,
    pub revision: u32,
    pub start_sample: u64,
    pub end_sample: u64,
}

#[derive(Deserialize)]
pub(crate) struct Token {
    bytes: Vec<u8>,
    logprob: f64,
}

#[derive(Deserialize)]
struct Candidates {
    fields: Vec<Candidate>,
}

#[derive(Deserialize)]
struct Candidate {
    kind: FieldKind,
    product: String,
    raw: String,
    amount: String,
    unit: String,
    evidence: String,
    polarity: Polarity,
    uncertain: bool,
    question: bool,
    conditional: bool,
    correction: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum InquiryStatus {
    Completed,
    SourceUnavailable,
    Overloaded,
    ExtractionUnavailable,
}

pub(crate) type Completion = (SourceSpan, InquiryStatus, Vec<InquiryField>);
type TaskResult = Result<(Id, (Completion, Event)), JoinError>;

#[derive(Clone)]
struct Provider {
    client: Client,
    endpoint: Url,
    credential: String,
    team: bool,
}

impl Provider {
    fn new(settings: &ConnectionSettings) -> Option<Self> {
        let team = settings.gateway.is_some();
        let endpoint = match &settings.gateway {
            Some(gateway) => {
                let mut url = Url::parse(gateway).ok()?;
                if url.scheme() != "wss" || url.path() != "/realtime" {
                    return None;
                }
                url.set_scheme("https").ok()?;
                url.set_path("/inquiry");
                url.set_query(None);
                url.set_fragment(None);
                url
            }
            None => Url::parse("https://api.openai.com/v1/responses").ok()?,
        };
        configure_tls();
        let client = Client::builder()
            .timeout(EXTRACT_LIMIT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .ok()?;
        Some(Self {
            client,
            endpoint,
            credential: settings.credential.clone(),
            team,
        })
    }

    async fn response(&self, item: &str, transcript: &str) -> Option<Value> {
        let body = if self.team {
            json!({"itemId": item})
        } else {
            let mut body: Value = serde_json::from_str(REQUEST_TEMPLATE).ok()?;
            body["input"] = json!(transcript);
            body
        };
        let mut response = self
            .client
            .post(self.endpoint.clone())
            .bearer_auth(&self.credential)
            .json(&body)
            .send()
            .await
            .ok()?;
        if response.status() != StatusCode::OK {
            return None;
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if bytes.len() + chunk.len() > RESPONSE_LIMIT {
                return None;
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes).ok()
    }
}

impl Candidates {
    fn parse(response: &Value) -> Option<Self> {
        if response["status"] != "completed" {
            return None;
        }
        let text = response["output"]
            .as_array()?
            .iter()
            .filter_map(|item| item["content"].as_array())
            .flatten()
            .find(|part| part["type"] == "output_text")?["text"]
            .as_str()?;
        serde_json::from_str(text).ok()
    }
}

pub(crate) struct Extractor {
    provider: Option<Provider>,
    pending: VecDeque<Pending>,
    pub tasks: JoinSet<(Completion, Event)>,
    active: HashMap<Id, (SourceSpan, AbortHandle)>,
}

struct Pending {
    item: String,
    span: SourceSpan,
    transcript: String,
    tokens: Vec<Token>,
    queued_at: Instant,
}

impl Extractor {
    pub fn new(connection: &ConnectionSettings) -> Self {
        Self {
            provider: Provider::new(connection),
            pending: VecDeque::new(),
            tasks: JoinSet::new(),
            active: HashMap::new(),
        }
    }

    pub fn enqueue(
        &mut self,
        item: String,
        span: SourceSpan,
        transcript: String,
        tokens: Vec<Token>,
    ) -> Option<InquiryStatus> {
        if self.provider.is_none() {
            return Some(InquiryStatus::ExtractionUnavailable);
        }
        if self.pending.len() >= MAX_QUEUED {
            return Some(InquiryStatus::Overloaded);
        }
        self.pending.push_back(Pending {
            item,
            span,
            transcript,
            tokens,
            queued_at: Instant::now(),
        });
        None
    }

    pub fn remaining(&self) -> bool {
        !self.pending.is_empty() || !self.tasks.is_empty()
    }

    pub fn finish_task(
        &mut self,
        result: TaskResult,
        started: Instant,
        emit: &impl Fn(Event) -> Result<(), Failure>,
    ) -> Result<(), Failure> {
        match result {
            Ok((id, (completion, usage))) => {
                emit(usage)?;
                if self.active.remove(&id).is_some() {
                    publish(completion, started, emit)?;
                }
            }
            Err(error) => {
                if let Some((span, _)) = self.active.remove(&error.id()) {
                    publish(
                        (span, InquiryStatus::ExtractionUnavailable, Vec::new()),
                        started,
                        emit,
                    )?;
                }
            }
        }
        Ok(())
    }

    // Completed captions stay valid across a reconnect. Jobs whose audio is
    // about to be submitted again must not produce late fields or take slots.
    pub fn invalidate_from(&mut self, sequence: u64) {
        self.pending.retain(|job| job.span.sequence < sequence);
        self.active.retain(|_, (span, handle)| {
            if span.sequence < sequence {
                return true;
            }
            handle.abort();
            false
        });
    }

    pub fn abandon(
        &mut self,
        started: Instant,
        emit: &impl Fn(Event) -> Result<(), Failure>,
    ) -> Result<(), Failure> {
        self.tasks.abort_all();
        for span in self
            .pending
            .drain(..)
            .map(|job| job.span)
            .chain(self.active.drain().map(|(_, (span, _))| span))
        {
            publish((span, InquiryStatus::Overloaded, Vec::new()), started, emit)?;
        }
        Ok(())
    }

    pub fn dispatch(
        &mut self,
        now: Instant,
        started: Instant,
        emit: &impl Fn(Event) -> Result<(), Failure>,
    ) -> Result<(), Failure> {
        while let Some(job) = self.pending.front() {
            if now.duration_since(job.queued_at) >= EXTRACT_LIMIT {
                let span = job.span;
                self.pending.pop_front();
                publish((span, InquiryStatus::Overloaded, Vec::new()), started, emit)?;
            } else {
                break;
            }
        }
        let Some(provider) = self.provider.as_ref() else {
            return Ok(());
        };
        while self.tasks.len() < CONCURRENT {
            let Some(Pending {
                item,
                span,
                transcript,
                tokens,
                ..
            }) = self.pending.pop_front()
            else {
                break;
            };
            let provider = provider.clone();
            emit(Event::PilotTiming {
                sequence: span.sequence,
                revision: span.revision,
                stage: "inquiryRequest",
                at_ms: millis(started),
            })?;
            let handle = self.tasks.spawn(async move {
                let response = provider
                    .response(&item, &transcript)
                    .await
                    .unwrap_or(Value::Null);
                let usage = Event::service_usage("inquiry", &response["usage"]);
                let (status, candidates) = match Candidates::parse(&response) {
                    Some(candidates) => (InquiryStatus::Completed, candidates.fields),
                    None => (InquiryStatus::ExtractionUnavailable, Vec::new()),
                };
                let fields = grounding::resolve(candidates, span, &transcript, &tokens);
                let result = (span, status, fields);
                (result, usage)
            });
            self.active.insert(handle.id(), (span, handle));
        }
        Ok(())
    }
}

pub(crate) fn publish(
    (span, status, fields): Completion,
    started: Instant,
    emit: &impl Fn(Event) -> Result<(), Failure>,
) -> Result<(), Failure> {
    emit(Event::InquiryFields {
        sequence: span.sequence,
        revision: span.revision,
        status,
        fields,
        at_ms: millis(started),
    })
}

fn bounded_match(text: &str, needle: &str) -> Option<usize> {
    bounded_matches(text, needle).next()
}

fn bounded_matches<'a>(text: &'a str, needle: &'a str) -> impl Iterator<Item = usize> + 'a {
    text.match_indices(needle)
        .filter(move |(_, matched)| !matched.is_empty())
        .filter_map(move |(start, matched)| {
            let before = text[..start].chars().rev();
            let after = text[start + matched.len()..].chars();
            (!touches_word(before) && !touches_word(after)).then_some(start)
        })
}

fn touches_word(mut outside: impl Iterator<Item = char>) -> bool {
    let joins_word = |c: char| c.is_alphanumeric() || matches!(c, '-' | '/' | '_');
    let next = outside.next();
    next.is_some_and(joins_word)
        || (matches!(next, Some('.' | ',')) && outside.next().is_some_and(joins_word))
}

fn amount_shape(amount: &str) -> bool {
    if parse_scale(amount).is_some() {
        return true;
    }
    let numeric = amount.replace(',', "");
    if numeric.chars().next().is_some_and(|c| c.is_ascii_digit())
        && (numeric.parse::<f64>().is_ok_and(f64::is_finite)
            || numeric.split_once(['–', '-']).is_some_and(|(a, b)| {
                [a, b]
                    .iter()
                    .all(|part| part.parse::<f64>().is_ok_and(f64::is_finite))
            }))
    {
        return true;
    }
    use grounding::NUMBER_WORDS;
    let words = number_words(amount);
    words.iter().any(|word| {
        NUMBER_WORDS
            .split_ascii_whitespace()
            .any(|part| part == *word)
    }) && words.iter().all(|word| {
        *word == "and"
            || word.parse::<f64>().is_ok_and(f64::is_finite)
            || NUMBER_WORDS
                .split_ascii_whitespace()
                .any(|part| part == *word)
    })
}

fn number_words(s: &str) -> Vec<&str> {
    s.split(|c: char| c.is_whitespace() || c == '-')
        .filter(|part| !part.is_empty())
        .collect()
}

fn amount_in_phrase(raw: &str, amount: &str, unit: &str) -> Option<usize> {
    // A compact measurement such as 200g/L needs a recognised suffix.
    if let Some(suffix) = raw.strip_prefix(amount)
        && suffix == unit
        && (known_quantity_unit(suffix) || known_concentration_unit(suffix))
    {
        return Some(0);
    }
    bounded_match(raw, amount)
}

fn known_quantity_unit(unit: &str) -> bool {
    let unit = unit.trim_end_matches('.').to_ascii_lowercase();
    let mass_or_volume = matches!(
        unit.as_str(),
        "mt" | "t"
            | "ton"
            | "tons"
            | "tonne"
            | "tonnes"
            | "metric ton"
            | "metric tons"
            | "metric tonne"
            | "metric tonnes"
            | "kg"
            | "kgs"
            | "kilo"
            | "kilos"
            | "kilogram"
            | "kilograms"
            | "g"
            | "gram"
            | "grams"
            | "mg"
            | "lb"
            | "lbs"
            | "pound"
            | "pounds"
            | "l"
            | "ltr"
            | "litre"
            | "litres"
            | "liter"
            | "liters"
            | "ml"
            | "gallon"
            | "gallons"
    );
    let count = matches!(
        unit.as_str(),
        "unit"
            | "units"
            | "roll"
            | "rolls"
            | "reel"
            | "reels"
            | "crate"
            | "crates"
            | "barrel"
            | "barrels"
            | "pc"
            | "pcs"
            | "piece"
            | "pieces"
            | "set"
            | "sets"
            | "bag"
            | "bags"
            | "sack"
            | "sacks"
            | "sachet"
            | "sachets"
            | "pack"
            | "packs"
            | "packet"
            | "packets"
            | "package"
            | "packages"
            | "carton"
            | "cartons"
            | "box"
            | "boxes"
            | "case"
            | "cases"
            | "bottle"
            | "bottles"
            | "drum"
            | "drums"
            | "pail"
            | "pails"
            | "canister"
            | "canisters"
            | "pallet"
            | "pallets"
            | "container"
            | "containers"
            | "ibc"
            | "ibcs"
            | "sample"
            | "samples"
    );
    mass_or_volume || count
}

fn known_concentration_unit(unit: &str) -> bool {
    matches!(
        unit.to_ascii_lowercase().as_str(),
        "%" | "percent"
            | "per cent"
            | "ppm"
            | "ppb"
            | "g/l"
            | "g/kg"
            | "mg/l"
            | "mg/kg"
            | "mg/ml"
            | "w/w"
            | "w/v"
            | "v/v"
    )
}

fn low_confidence(text: &str, start: usize, end: usize, tokens: &[Token]) -> bool {
    if tokens.is_empty() {
        return true;
    }
    let mut bytes = 0;
    for token in tokens {
        let next = bytes + token.bytes.len();
        if text.as_bytes().get(bytes..next) != Some(token.bytes.as_slice()) {
            return true;
        }
        if bytes < end && next > start && token.logprob < -0.7 {
            return true;
        }
        bytes = next;
        if bytes >= end {
            return false;
        }
    }
    true
}

fn clause_context(text: &str, start: usize, end: usize) -> (usize, &str) {
    // Include neighbouring words in the same sentence so a narrow quote cannot
    // promote a value cited inside a question, condition or exclusion.
    let mut left = 0;
    let mut right = text.len();
    let mut characters = text.char_indices().peekable();
    while let Some((at, mark)) = characters.next() {
        if matches!(mark, '?' | '!' | ';' | '.' | '\n')
            && characters
                .peek()
                .is_none_or(|(_, next)| next.is_whitespace())
        {
            let boundary = at + mark.len_utf8();
            if boundary <= start {
                left = boundary;
            } else if boundary >= end {
                right = boundary;
                break;
            }
        }
    }
    let context = &text[left..right];
    (
        left + context.len() - context.trim_start().len(),
        context.trim(),
    )
}

fn validate(
    candidate: Candidate,
    span: SourceSpan,
    text: &str,
    tokens: &[Token],
) -> Option<InquiryField> {
    let Candidate {
        kind,
        product,
        raw,
        amount,
        unit,
        evidence,
        mut polarity,
        uncertain,
        question,
        conditional,
        correction,
    } = candidate;
    if [&product, &raw, &amount, &unit, &evidence]
        .iter()
        .any(|s| s.trim() != s.as_str() || s.len() > 360 || s.contains(['\r', '\n']))
    {
        return None;
    }
    let mut positions = bounded_matches(text, &evidence);
    let quote_start = positions.next()?;
    let repeated_quote = positions.next().is_some();
    let raw_offset = bounded_match(&evidence, &raw)?;
    let raw_start = quote_start + raw_offset;
    let (start, context) = clause_context(text, raw_start, raw_start + raw.len());
    let end = start + context.len();
    // If the model supplied an unsupported product, reject the association and keep the literal candidate.
    let product = if bounded_match(&evidence, &product).is_some()
        && bounded_match(context, &product).is_some()
    {
        product
    } else {
        String::new()
    };
    let lower = context.to_lowercase().replace('’', "'");
    let words: Vec<_> = lower
        .split(|c: char| !c.is_alphabetic() && c != '\'')
        .collect();
    let explicitly_negated = words.iter().any(|word| {
        matches!(
            *word,
            "no" | "not"
                | "never"
                | "without"
                | "except"
                | "exclude"
                | "excluded"
                | "reject"
                | "cannot"
        ) || word.ends_with("n't")
    });
    let instead = context.to_ascii_lowercase().find("instead of");
    let alternative = words
        .iter()
        .any(|word| matches!(*word, "rather" | "versus" | "or" | "unless"));
    let replacement = instead.is_some_and(|at| raw_start + raw.len() <= start + at);
    let before_value = context[..raw_start - start]
        .to_ascii_lowercase()
        .replace('’', "'");
    let simple_exclusion = before_value
        .split_whitespace()
        .any(|word| matches!(word, "never" | "not" | "without" | "no") || word.ends_with("n't"));
    if polarity == Polarity::Affirmative
        && simple_exclusion
        && !alternative
        && !words
            .iter()
            .any(|word| matches!(*word, "and" | "but" | "only" | "instead"))
    {
        polarity = Polarity::Negative;
    }
    if repeated_quote
        || (polarity == Polarity::Affirmative
            && (explicitly_negated || alternative || (instead.is_some() && !replacement)))
        || (polarity == Polarity::Negative && !explicitly_negated && instead.is_none())
    {
        polarity = Polarity::Ambiguous;
    }
    let question = question || context.contains('?');
    let conditional = conditional || words.iter().any(|word| matches!(*word, "if" | "unless"));
    // Only a source cue can promote a replacement. Conflicting candidates remain reviewable.
    let replacement_cue = [
        "make that",
        "change that to",
        "i mean",
        "correction",
        "correct that to",
        "amend that to",
    ]
    .iter()
    .any(|cue| bounded_match(&before_value, cue).is_some());
    let correction = replacement_cue
        || replacement
        || (correction
            && [
                "sorry", "actually", "change", "correct", "revise", "instead",
            ]
            .iter()
            .any(|word| words.contains(word)));
    let numeric = matches!(
        kind,
        FieldKind::Quantity | FieldKind::Concentration | FieldKind::Price
    );
    let mut missing_unit = false;
    let (value, unit) = if numeric {
        let normalized = amount.to_ascii_lowercase();
        if amount.is_empty() || !amount_shape(&normalized) {
            return None;
        }
        let offset = amount_in_phrase(&raw, &amount, &unit)?;
        let left = raw[..offset].trim();
        let right = raw[offset + amount.len()..].trim();
        // Bind a unit to this amount. Separate quoted values elsewhere do not support a unit.
        let unit_bound = !unit.is_empty()
            && (left == unit || right == unit || format!("{left} {right}") == unit);
        if !unit.is_empty() && !unit_bound {
            return None;
        }
        missing_unit = !unit_bound;
        (
            parse_scale(&normalized).map_or_else(|| amount.clone(), |value| value.to_string()),
            if unit_bound { unit } else { String::new() },
        )
    } else {
        (raw.clone(), String::new())
    };
    if kind == FieldKind::SampleRequest
        && !words
            .iter()
            .any(|word| matches!(*word, "sample" | "samples" | "specimen" | "specimens"))
    {
        return None;
    }
    if kind == FieldKind::Port
        && !words.iter().any(|word| {
            matches!(
                *word,
                "port" | "seaport" | "harbour" | "harbor" | "terminal" | "cif" | "fob" | "cfr"
            )
        })
    {
        return None;
    }
    let sensitive = numeric
        || raw.chars().any(|c| c.is_ascii_digit())
        || matches!(
            kind,
            FieldKind::Product
                | FieldKind::Formulation
                | FieldKind::Packaging
                | FieldKind::TradeTerm
        );
    let measurement_uncertain = match kind {
        FieldKind::Quantity => !known_quantity_unit(&unit),
        FieldKind::Concentration => !known_concentration_unit(&unit),
        FieldKind::Price => !grounding::has_currency(&raw),
        _ => false,
    };
    let tentative = numeric
        && words.iter().any(|word| {
            matches!(
                *word,
                "could" | "can" | "may" | "might" | "maybe" | "possibly"
            )
        });
    let uncertain = uncertain
        || missing_unit
        || measurement_uncertain
        || (numeric && grounding::qualified(kind, &amount.to_ascii_lowercase(), &lower))
        || tentative
        || (sensitive && low_confidence(text, raw_start, raw_start + raw.len(), tokens));
    Some(InquiryField {
        product,
        kind,
        raw,
        value,
        unit,
        evidence: context.to_owned(),
        display: String::new(),
        uncertain,
        question,
        correction,
        conditional,
        polarity,
        source: Some(EvidenceLocation {
            sequence: span.sequence,
            revision: span.revision,
            start_sample: span.start_sample,
            end_sample: span.end_sample,
            start_byte: start,
            end_byte: end,
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SPAN: SourceSpan = SourceSpan {
        sequence: 9,
        revision: 2,
        start_sample: 23_040,
        end_sample: 94_080,
    };

    fn proposed(kind: FieldKind, raw: &str, evidence: &str) -> Candidate {
        Candidate {
            kind,
            product: "ZX-741".into(),
            raw: raw.into(),
            amount: String::new(),
            unit: String::new(),
            evidence: evidence.into(),
            polarity: Polarity::Affirmative,
            uncertain: false,
            question: false,
            conditional: false,
            correction: false,
        }
    }

    fn exact(candidate: Candidate, source: &str) -> Option<InquiryField> {
        let tokens = [Token {
            bytes: source.as_bytes().to_vec(),
            logprob: -0.1,
        }];
        validate(candidate, SPAN, source, &tokens)
    }

    #[test]
    fn rejects_invented_quantity_and_shortened_model_codes() {
        let source = "Please send samples of ZX-741/2 to Manila.";
        let mut phantom = proposed(FieldKind::Quantity, "2 packs", "send samples of ZX-741/2");
        phantom.amount = "2".into();
        phantom.unit = "packs".into();
        assert!(exact(phantom, source).is_none());
        assert!(exact(proposed(FieldKind::Product, "ZX-741", "ZX-741/2"), source).is_none());

        let action = exact(
            proposed(
                FieldKind::SampleRequest,
                "send samples",
                "send samples of ZX-741/2",
            ),
            source,
        )
        .unwrap();
        assert_eq!(action.value, "send samples");
        assert_eq!(action.evidence, source);
        assert!(action.product.is_empty());
        let reference = action.source.unwrap();
        assert_eq!(
            &source[reference.start_byte..reference.end_byte],
            action.evidence
        );
        assert_eq!(
            (
                reference.sequence,
                reference.revision,
                reference.start_sample,
                reference.end_sample
            ),
            (9, 2, 23_040, 94_080)
        );
    }

    #[test]
    fn binds_amount_unit_and_product_without_copying_another_clause() {
        let source = "Café needs ZX-741. We require 12.50 tonnes of QK-19.";
        let mut candidate = proposed(FieldKind::Quantity, "50 tonnes", "12.50 tonnes of QK-19");
        candidate.amount = "50".into();
        candidate.unit = "tonnes".into();
        assert!(exact(candidate, source).is_none());

        let mut candidate = proposed(FieldKind::Quantity, "12.50 tonnes", source);
        candidate.amount = "12.50".into();
        candidate.unit = "litres".into();
        assert!(exact(candidate, source).is_none());

        let mut candidate = proposed(FieldKind::Quantity, "12.50 tonnes", source);
        candidate.amount = "12.50".into();
        candidate.unit = "tonnes".into();
        let field = exact(candidate, source).unwrap();
        assert_eq!(field.value, "12.50");
        assert!(field.product.is_empty());
        let loc = field.source.unwrap();
        assert_eq!(
            &source[loc.start_byte..loc.end_byte],
            "We require 12.50 tonnes of QK-19."
        );
    }

    #[test]
    fn checks_scope_even_when_the_candidate_quotes_only_the_value() {
        let mut candidate = proposed(FieldKind::Concentration, "35%", "ZX-741 at 35%");
        candidate.amount = "35".into();
        candidate.unit = "%".into();
        let field = exact(
            candidate,
            "If we cannot get ZX-741 at 35%, can you send another grade?",
        )
        .unwrap();
        assert_eq!(field.polarity, Polarity::Ambiguous);
        assert!(field.question && field.conditional);
        assert!(field.evidence.starts_with("If we cannot"));

        let mut candidate = proposed(
            FieldKind::Quantity,
            "20 cartons",
            "ZX-741, make that 20 cartons",
        );
        candidate.amount = "20".into();
        candidate.unit = "cartons".into();
        candidate.correction = true;
        let field = exact(candidate, "For ZX-741, make that 20 cartons instead of 10.").unwrap();
        assert!(field.correction);
        assert_eq!(field.polarity, Polarity::Affirmative);
    }

    #[test]
    fn keeps_unquantified_and_low_confidence_values_reviewable() {
        let mut candidate = proposed(FieldKind::Quantity, "twenty", "ZX-741, twenty");
        candidate.amount = "twenty".into();
        let field = exact(candidate, "ZX-741, twenty.").unwrap();
        assert!(field.unit.is_empty() && field.uncertain);

        let mut candidate = proposed(
            FieldKind::Quantity,
            "two lakh sachets",
            "ZX-741 needs two lakh sachets",
        );
        candidate.amount = "two lakh".into();
        candidate.unit = "sachets".into();
        let field = validate(candidate, SPAN, "ZX-741 needs two lakh sachets.", &[]).unwrap();
        assert_eq!(field.value, "200000");
        assert!(field.uncertain);
    }

    #[test]
    fn separates_a_count_of_product_types_from_a_purchase_quantity() {
        let mut candidate = proposed(
            FieldKind::Quantity,
            "three stabilizers",
            "three stabilizers",
        );
        candidate.product = "stabilizers".into();
        candidate.amount = "three".into();
        candidate.unit = "stabilizers".into();
        let field = exact(candidate, "We could use three stabilizers or one premix.").unwrap();
        assert!(field.uncertain);
        assert_eq!(field.polarity, Polarity::Ambiguous);

        let mut candidate = proposed(FieldKind::Concentration, "200g/L", "ZX-741 at 200g/L");
        candidate.amount = "200".into();
        candidate.unit = "g/L".into();
        let field = exact(candidate, "ZX-741 at 200g/L.").unwrap();
        assert!(!field.uncertain);
        assert_eq!(field.value, "200");
        assert_eq!(field.unit, "g/L");
    }
    #[tokio::test]
    async fn a_finished_task_cannot_publish_after_its_revision_is_invalidated() {
        use std::cell::RefCell;
        let connection = ConnectionSettings {
            model: crate::DEFAULT_MODEL.into(),
            credential: String::new(),
            gateway: None,
        };
        let mut worker = Extractor::new(&connection);
        let handle = worker.tasks.spawn(async {
            (
                (SPAN, InquiryStatus::Completed, Vec::new()),
                Event::service_usage("inquiry", &Value::Null),
            )
        });
        worker.active.insert(handle.id(), (SPAN, handle));
        let completed = worker.tasks.join_next_with_id().await.unwrap();
        worker.invalidate_from(SPAN.sequence);
        let events = RefCell::new(Vec::new());
        worker
            .finish_task(completed, Instant::now(), &|event| {
                events.borrow_mut().push(event);
                Ok(())
            })
            .unwrap();
        let recorded = events.into_inner();
        assert!(matches!(recorded.as_slice(), [Event::ServiceUsage { .. }]));
    }

    #[tokio::test]
    async fn bounded_backlog_and_drain_report_each_unfinished_job_once() {
        use std::cell::Cell;
        let settings = ConnectionSettings {
            model: crate::DEFAULT_MODEL.into(),
            credential: String::new(),
            gateway: None,
        };
        let mut worker = Extractor::new(&settings);
        for i in 0..MAX_QUEUED {
            assert_eq!(
                worker.enqueue(
                    i.to_string(),
                    SourceSpan {
                        sequence: i as u64,
                        ..SPAN
                    },
                    "Please confirm the quantity.".into(),
                    Vec::new()
                ),
                None
            );
        }
        assert_eq!(
            worker.enqueue("full".into(), SPAN, "Send our samples.".into(), Vec::new()),
            Some(InquiryStatus::Overloaded)
        );
        let count = Cell::new(0);
        let sink = |event| {
            assert!(matches!(
                event,
                Event::InquiryFields {
                    status: InquiryStatus::Overloaded,
                    ..
                }
            ));
            count.set(count.get() + 1);
            Ok(())
        };
        worker.abandon(Instant::now(), &sink).unwrap();
        worker.abandon(Instant::now(), &sink).unwrap();
        assert_eq!(count.get(), MAX_QUEUED);
    }
    #[test]
    fn explicit_codes_are_lossless_including_zeroes_and_original_spans() {
        for (spoken, expected) in [
            ("The part number is R X zero six seven.", "RX067"),
            ("Serial number: ZL-1002", "ZL1002"),
            ("Our item code is FL eight eight two.", "FL882"),
        ] {
            let fields = literal_result(spoken, SPAN, &[]).unwrap();
            let f = &fields[0];
            assert_eq!(f.value, expected);
            let source = f.source.unwrap();
            assert_eq!(&spoken[source.start_byte..source.end_byte], f.evidence);
            assert!(f.evidence.contains(&f.raw) && f.uncertain);
        }
        for sentence in [
            "Please ship RX-12 on Friday.",
            "The quantity is ten cartons.",
            "The model is LX six or four.",
            "The batch code is MX21 and the quantity is 50 cases.",
            "Do not buy model PF-11.",
            "The product is ice cream.",
            "The item code is PQ8/17.",
        ] {
            assert!(literal_result(sentence, SPAN, &[]).is_none(), "{sentence}");
        }
    }
}
