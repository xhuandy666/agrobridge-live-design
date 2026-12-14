//! Bind measurements to their literal words in one ASR clause. A classifier
//! may identify a field, but it cannot supply a price, unit or item not spoken.
use std::sync::LazyLock;

use regex::Regex;

use super::{
    Candidate, FieldKind, InquiryField, Polarity, SourceSpan, Token, bounded_match, clause_context,
    known_concentration_unit, known_quantity_unit, low_confidence, touches_word, validate,
};

pub(super) const NUMBER_WORDS: &str = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million billion lakh lakhs crore crores half quarter point";
const CURRENCY: &str =
    r"(?:[$€£¥]|(?:USD|EUR|GBP|INR|CNY|AED|PKR|CAD|AUD|dollars?|euros?|rupees?|yuan|dirhams?)\b)";
static MONEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"(?i){CURRENCY}")).unwrap());
static AMOUNT: LazyLock<Regex> = LazyLock::new(|| {
    let words = NUMBER_WORDS.replace(' ', "|");
    let word = format!(r"(?:{words})\b");
    Regex::new(&format!(
        r"(?i)(?P<prefix>{CURRENCY}\s*)?(?P<amount>[0-9]+(?:[.,][0-9]+)*(?:\s+(?:lakhs?|crores?)\b)?|{word}(?:(?:\s+(?:and\s+)?|-){word}){{0,7}})"
    )).unwrap()
});
static UNIT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*(%|metric tons?\b|metric tonnes?\b|per cent\b|[a-z]+(?:/[a-z]+)?)")
        .unwrap()
});
static BASIS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^\s*(?:/|per\s+|a\s+|each\b)(?:[a-z]+)?").unwrap());
static REQUEST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:need|require|want|buy|order|take|ship|send|deliver|supply|purchase|quantity|dispatch|make that|change|correction|instead of)\b").unwrap()
});
static QUALIFIED_AMOUNT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:between|approximately|approx|around|about|roughly|almost|up to|at least|at most|no more than|no less than|over|under|minimum|maximum|more than|less than|plus or minus)\b|[≤≥<>±]|\d\s*(?:to\b|[-–])\s*\d").unwrap()
});
static PER_UNIT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\bper\s+(?:lit(?:er|re)s?|kg|kilograms?|hectares?|acres?|bags?|boxes|cartons?|bottles?|day|week|month|year)\b").unwrap()
});

pub(super) fn qualified(kind: FieldKind, amount: &str, context: &str) -> bool {
    if QUALIFIED_AMOUNT.is_match(context) {
        return true;
    }
    match kind {
        FieldKind::Price => context.contains("cents") && context.contains("and"),
        FieldKind::Quantity => {
            PER_UNIT.is_match(context)
                || amount.split_once(" and ").is_some_and(|(before, _)| {
                    !["hundred", "thousand", "million", "lakh", "crore"]
                        .iter()
                        .any(|word| before.ends_with(word))
                })
        }
        _ => false,
    }
}
static PRODUCT_END: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)[,;:?!]|\s+(?:and|or|but|if|unless|to|from|at|by|in|with|for|before|after|on|instead|please|per|as|this|next|tomorrow|today)\b").unwrap()
});
static IDENTIFIER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:model|batch|grade|part|item|product|stock|serial|catalog(?:ue)?)(?:\s+(?:number|code|id|no\.?))?\s*(?:is\s+|[:#]\s*|\s+)([a-z]{1,10}[- /]?[0-9][a-z0-9/-]{1,24})\b").unwrap()
});
static SOLE_IDENTIFIER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?i:(?:the |our |your |my )?(?:spare )?(?:model|batch|grade|part|item|reference|stock|serial|catalog(?:ue)?|sku)(?: (?:number|code|id|no\.?))?(?: is |[:#] ?))(?P<raw>(?P<letters>[A-Z](?:[ .]?[A-Z]){0,6})[ -]?(?P<digits>[0-9](?:[ -]?[0-9]){1,11}|[A-Za-z]+(?:[ -][A-Za-z]+){1,11}))[.!?]?$").unwrap()
});

/// Normalize only an entire, explicitly labelled identifier. Preserve the
/// original words and byte range, including spoken and leading zeroes. Any
/// other clause, suffix, alternative or quantity goes to normal extraction.
pub(super) fn identifier(text: &str, span: SourceSpan, tokens: &[Token]) -> Option<InquiryField> {
    let input = text.trim();
    let matched = SOLE_IDENTIFIER.captures(input)?;
    let raw = &matched["raw"];
    let mut code = matched["letters"].replace([' ', '.'], "");
    for group in matched["digits"].split([' ', '-']) {
        if group.bytes().all(|ch| ch.is_ascii_digit()) {
            code.push_str(group);
        } else {
            let digit = NUMBER_WORDS
                .split_ascii_whitespace()
                .take(10)
                .position(|word| word.eq_ignore_ascii_case(group))?;
            code.push(char::from_digit(digit as u32, 10)?);
        }
    }
    let mut item = candidate(FieldKind::Product, raw, input);
    item.product = raw.into();
    let mut field = validate(item, span, text, tokens)?;
    field.uncertain |= code != raw;
    field.value = code;
    Some(field)
}
static PACK_CONTENTS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:pack|package|wrap)\s+(?:the\s+|our\s+)?([\p{L}0-9/-]+(?:\s+[\p{L}0-9/-]+){0,4}?)\s+(?:in|into|using|with)\b").unwrap()
});
static TRADE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:EXW|FCA|CPT|CIP|DAP|DPU|DDP|FAS|FOB|CFR|CIF|incoterms?|terms?|credit|deposit|advance|prepaid|freight|insurance|payment|delivery terms|shipment terms|lead time)\b").unwrap()
});

pub(super) fn social_only(text: &str) -> bool {
    let lower = text
        .trim()
        .trim_end_matches(['.', '!', ','])
        .to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "ok" | "okay"
            | "thanks"
            | "thank you"
            | "thank you very much"
            | "thank you so much"
            | "hello"
            | "hello there"
            | "goodbye"
            | "bye"
            | "bye bye"
            | "take care"
    )
}

pub(super) fn has_currency(raw: &str) -> bool {
    MONEY.is_match(raw)
}

fn explicit_product(rest: &str) -> Option<&str> {
    let rest = rest.trim();
    let (preposition, noun) = rest.split_once(char::is_whitespace)?;
    if !matches!(preposition.to_ascii_lowercase().as_str(), "of" | "for") {
        return None;
    }
    let noun = noun.trim();
    let name = PRODUCT_END.split(noun).next()?.trim().trim_end_matches('.');
    let name = match name.split_once(' ') {
        Some((article, subject))
            if matches!(article.to_ascii_lowercase().as_str(), "the" | "a" | "an") =>
        {
            subject
        }
        _ => name,
    };
    if name.is_empty()
        || name.split_whitespace().count() > 5
        || !name.contains(char::is_alphabetic)
        || matches!(
            name.to_ascii_lowercase().as_str(),
            "it" | "that" | "these" | "those" | "them" | "us" | "me" | "you"
        )
    {
        return None;
    }
    Some(name)
}

fn candidate(kind: FieldKind, raw: &str, evidence: &str) -> Candidate {
    Candidate {
        kind,
        product: String::new(),
        raw: raw.into(),
        evidence: evidence.into(),
        amount: String::new(),
        unit: String::new(),
        polarity: Polarity::Affirmative,
        uncertain: false,
        question: false,
        conditional: false,
        correction: false,
    }
}

fn measurements(text: &str) -> Vec<Candidate> {
    let mut result = Vec::new();
    for capture in AMOUNT.captures_iter(text) {
        let matched = capture.get(0).unwrap();
        let amount = capture.name("amount").unwrap();
        let start = matched.start();
        if touches_word(text[..start].chars().rev()) {
            continue;
        }
        let mut end = amount.end();
        let prefix = capture.name("prefix").map_or("", |p| p.as_str().trim());
        let suffix = UNIT.captures(&text[end..]).and_then(|c| c.get(1));
        let unit = suffix.map_or("", |s| s.as_str());
        let kind = if !prefix.is_empty() || has_currency(unit) {
            if prefix.is_empty() {
                end += suffix.unwrap().end();
            }
            if let Some(basis) = BASIS.find(&text[end..]) {
                end += basis.end();
            }
            FieldKind::Price
        } else if let Some(suffix) = suffix {
            end += suffix.end();
            if known_concentration_unit(unit) {
                FieldKind::Concentration
            } else if known_quantity_unit(unit) {
                FieldKind::Quantity
            } else {
                continue;
            }
        } else {
            continue;
        };
        if touches_word(text[end..].chars()) {
            continue;
        }
        let (left, clause) = clause_context(text, start, end);
        let Some(rest) = clause.get(end - left..) else {
            continue;
        };
        let lower = clause.to_ascii_lowercase();
        if kind == FieldKind::Quantity {
            if !REQUEST.is_match(clause) || PER_UNIT.is_match(clause) {
                continue;
            }
            // A weight describing the size of a container is not an order total.
            if let Some(next) = rest.split_whitespace().next()
                && known_quantity_unit(next.trim_end_matches(['.', ',', '?']))
            {
                continue;
            }
        }
        if kind == FieldKind::Price
            && !(lower.contains("price")
                || lower.contains("quot")
                || lower.contains("cost")
                || lower.contains("per ")
                || lower.contains('/'))
        {
            continue;
        }
        if kind == FieldKind::Concentration
            && (lower.contains("discount")
                || lower.contains("deposit")
                || lower.contains("tax")
                || lower.contains("advance"))
        {
            continue;
        }
        let mut proposed = candidate(kind, &text[start..end], clause);
        proposed.amount = amount.as_str().into();
        proposed.unit = format!("{} {}", prefix, text[amount.end()..end].trim())
            .trim()
            .into();
        proposed.product = explicit_product(rest).unwrap_or_default().to_owned();
        proposed.correction = lower.contains("change") || lower.contains("revise");
        result.push(proposed);
        if result.len() == 8 {
            break;
        }
    }
    result
}

fn prepare(mut item: Candidate, text: &str) -> Option<Candidate> {
    // Some valid structured responses leave raw empty but quote a literal
    // product. Use that exact source span only, never an invented normalized value.
    if item.kind == FieldKind::Product && !item.product.trim().is_empty() {
        item.raw = item.product.trim().to_owned();
    }
    if item.raw.is_empty() {
        return None;
    }
    let start = bounded_match(text, &item.raw)?;
    let end = start + item.raw.len();
    if bounded_match(&item.evidence, &item.raw).is_none()
        || bounded_match(text, &item.evidence).is_none()
    {
        if text.matches(&item.raw).count() != 1 {
            return None;
        }
        item.evidence = clause_context(text, start, end).1.into();
    }
    if item.kind == FieldKind::Product {
        if item.raw.split_whitespace().count() > 6 {
            return None;
        }
        item.product.clone_from(&item.raw);
    }
    if item.kind == FieldKind::Packaging
        && item.product.is_empty()
        && let Some(capture) = PACK_CONTENTS.captures(&item.evidence)
    {
        item.product = capture[1].to_owned();
    }
    if item.kind == FieldKind::SampleRequest && item.product.is_empty() {
        let lower = item.evidence.to_ascii_lowercase();
        if let Some((at, term)) = lower.match_indices("sample").next() {
            let rest = &item.evidence[at + term.len()..];
            item.product = explicit_product(rest.trim_start_matches('s'))
                .unwrap_or_default()
                .into();
        }
    }
    if item.kind == FieldKind::TradeTerm && !explicit_trade_term(&item) {
        return None;
    }
    if item.kind == FieldKind::SampleRequest {
        // A bare mention or an isolated pack count cannot establish an action.
        let referent = item.raw.to_ascii_lowercase();
        let complete_action = REQUEST.is_match(&item.evidence)
            || item
                .evidence
                .to_ascii_lowercase()
                .split_whitespace()
                .any(|word| {
                    matches!(
                        word,
                        "provide" | "offer" | "request" | "receive" | "mail" | "arrange"
                    )
                });
        item.uncertain |=
            !complete_action || !referent.contains("sample") && !referent.contains("specimen");
    }
    Some(item)
}

fn explicit_trade_term(item: &Candidate) -> bool {
    let whole_question = item.evidence.contains('?') && item.raw == item.evidence;
    let abbreviation = item
        .raw
        .split_whitespace()
        .any(|word| word.len() > 1 && word.chars().all(|c| c.is_ascii_uppercase()));
    TRADE.is_match(&item.raw) && (!whole_question || abbreviation)
}

fn same_field(a: &InquiryField, b: &InquiryField) -> bool {
    if a.kind != b.kind || a.evidence != b.evidence || a.polarity != b.polarity {
        return false;
    }
    let same_value = a.value.eq_ignore_ascii_case(&b.value);
    let same_scope =
        a.product.is_empty() || b.product.is_empty() || a.product.eq_ignore_ascii_case(&b.product);
    let same_unit = a.unit.is_empty()
        || b.unit.is_empty()
        || a.unit.eq_ignore_ascii_case(&b.unit)
        || (!a.unit.is_empty()
            && b.unit
                .strip_prefix(&a.unit)
                .is_some_and(|rest| rest.starts_with(" of ")));
    same_scope && same_value && same_unit
}

pub(super) fn resolve(
    candidates: Vec<Candidate>,
    span: SourceSpan,
    text: &str,
    tokens: &[Token],
) -> Vec<InquiryField> {
    let mut fields: Vec<InquiryField> = Vec::new();
    let generated = candidates
        .into_iter()
        .take(8)
        .filter_map(|candidate| prepare(candidate, text));
    let codes = IDENTIFIER.captures_iter(text).take(4).map(|capture| {
        let id = capture.get(1).unwrap();
        let mut item = candidate(
            FieldKind::Product,
            id.as_str(),
            clause_context(text, id.start(), id.end()).1,
        );
        item.product.clone_from(&item.raw);
        item
    });
    for candidate in measurements(text).into_iter().chain(codes).chain(generated) {
        let Some(mut field) = validate(candidate, span, text, tokens) else {
            continue;
        };
        // The same count can arrive as two model slots, e.g. a bare number
        // and a container. Keep the complete literal measurement once.
        if field.kind == FieldKind::Packaging
            && fields.iter().any(|prior| {
                prior.kind == FieldKind::Quantity
                    && prior.evidence == field.evidence
                    && prior.unit.eq_ignore_ascii_case(&field.raw)
            })
        {
            continue;
        }
        if let Some(prior) = fields.iter_mut().find(|prior| same_field(prior, &field)) {
            if prior.product.is_empty() {
                prior.product = field.product;
            }
            prior.conditional |= field.conditional;
            prior.question |= field.question;
            prior.correction |= field.correction;
            if prior.unit.eq_ignore_ascii_case(&field.unit) {
                prior.uncertain |= field.uncertain;
            }
            continue;
        }
        if field.kind != FieldKind::Product && field.product.eq_ignore_ascii_case(&field.raw) {
            field.product.clear();
        }
        fields.push(field);
    }
    // A product association can be more specific than a standalone product
    // candidate. Expose it once with its own verbatim evidence and confidence.
    let mut products = Vec::new();
    for field in &fields {
        if !matches!(
            field.kind,
            FieldKind::Quantity
                | FieldKind::Packaging
                | FieldKind::Price
                | FieldKind::SampleRequest
                | FieldKind::Concentration
        ) || field.product.is_empty()
            || field.product.split_whitespace().count() > 6
            || fields
                .iter()
                .chain(&products)
                .any(|p| p.kind == FieldKind::Product && p.raw.eq_ignore_ascii_case(&field.product))
        {
            continue;
        }
        let mut product = candidate(FieldKind::Product, &field.product, &field.evidence);
        product.product.clone_from(&field.product);
        product.polarity = field.polarity;
        product.question = field.question;
        product.conditional = field.conditional;
        product.uncertain = field.uncertain;
        if let Some(product) = validate(product, span, text, tokens) {
            products.push(product);
        }
    }
    fields.extend(products);
    for field in &mut fields {
        if !field.product.is_empty()
            && let Some(loc) = field.source
            && let Some(offset) = bounded_match(&field.evidence, &field.product)
        {
            let start = loc.start_byte + offset;
            field.uncertain |= low_confidence(text, start, start + field.product.len(), tokens);
        }
    }
    fields
}

#[cfg(test)]
mod tests {
    use super::*;

    fn extract(text: &str, proposals: Vec<Candidate>) -> Vec<InquiryField> {
        let span = SourceSpan {
            sequence: 11,
            revision: 2,
            start_sample: 0,
            end_sample: 24_000,
        };
        let tokens = [Token {
            bytes: text.as_bytes().to_vec(),
            logprob: -0.02,
        }];
        resolve(proposals, span, text, &tokens)
    }

    #[test]
    fn missing_slots_recover_only_from_a_complete_measured_phrase() {
        let text = "Make that 36 crates of cotton.";
        let mut amount = candidate(FieldKind::Quantity, "36", text);
        amount.amount = "36".into();
        let packaging = candidate(FieldKind::Packaging, "crates", text);
        let fields = extract(text, vec![amount, packaging]);
        assert_eq!(fields.len(), 2);
        let count = &fields[0];
        assert_eq!(
            (&*count.value, &*count.unit, &*count.product),
            ("36", "crates", "cotton")
        );
        assert!(count.correction && !count.uncertain);
        assert_eq!(fields[1].kind, FieldKind::Product);
        assert!(fields.iter().all(|f| f.source.unwrap().revision == 2));
    }

    #[test]
    fn rates_stock_codes_and_pack_sizes_cannot_turn_into_order_totals() {
        for text in [
            "Use 16 litres per hectare.",
            "Send model XR-12-500.",
            "Please send coffee in 7 kg bags.",
            "The discount is 18 percent.",
            "Please send a sample, any size.",
            "We need a quote on QK-27/9.",
        ] {
            assert!(
                !extract(text, vec![]).iter().any(|field| matches!(
                    field.kind,
                    FieldKind::Quantity | FieldKind::Concentration
                )),
                "{text}"
            );
        }
        let fields = extract("The item number is LZ-908.", vec![]);
        assert_eq!(fields[0].value, "LZ-908");
    }

    #[test]
    fn keeps_roles_for_nearby_products_and_price_bases() {
        let text = "We want 6 boxes of apples and 10 drums of oil.";
        let fields = extract(text, vec![]);
        let pairs: Vec<_> = fields
            .iter()
            .filter(|f| f.kind == FieldKind::Quantity)
            .map(|f| (f.product.as_str(), f.value.as_str(), f.unit.as_str()))
            .collect();
        assert_eq!(pairs, [("apples", "6", "boxes"), ("oil", "10", "drums")]);
        let price = extract("Can you quote $4.25 per carton for soap?", vec![]);
        assert_eq!(price[0].raw, "$4.25 per carton");
        assert!(price[0].question);
        assert_eq!(price[0].product, "soap");
    }

    #[test]
    fn no_local_action_on_names_negation_or_mixed_speech() {
        assert!(social_only(" Thank you! "));
        for speech in [
            "No.",
            "Yes",
            "Okay, cancel it.",
            "Thank you, send one sample.",
            "Hello?",
            "OK-73",
        ] {
            assert!(!social_only(speech));
        }
        let negative = extract("Do not send 40 drums of resin.", vec![]);
        assert_eq!(negative[0].polarity, Polarity::Negative);
        let conditional = extract(
            "If the sample passes, deliver twenty sacks of flour.",
            vec![],
        );
        assert_eq!(conditional.len(), 2);
        assert!(conditional.iter().all(|field| field.conditional));
    }
    #[test]
    fn ranges_and_pack_sizes_do_not_turn_into_definite_orders() {
        let examples = [
            "We need between 16 and 23 bags of oats.",
            "Please order about 48 bottles of juice.",
            "We need at least 70 cartons of paper.",
            "Please ship 3 grams per litre of detergent.",
            "The unit price is four dollars and thirty cents per piece.",
            "Order one hundred and twenty bags of beans.",
        ];
        for text in examples {
            let unsafe_values = extract(text, vec![])
                .into_iter()
                .filter(|field| {
                    matches!(field.kind, FieldKind::Price | FieldKind::Quantity)
                        && !field.uncertain
                        && field.polarity == Polarity::Affirmative
                        && !field.question
                        && !field.conditional
                        && field.value != "one hundred and twenty"
                })
                .map(|field| field.value)
                .collect::<Vec<_>>();
            assert!(
                unsafe_values.is_empty(),
                "Unexpected exact values {unsafe_values:?} for {text}"
            );
        }
        let full = extract("Order one hundred and twenty bags of beans.", vec![]);
        assert_eq!(full[0].value, "one hundred and twenty");
        assert!(!full[0].uncertain);
    }
}
