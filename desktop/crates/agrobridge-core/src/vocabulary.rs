use std::collections::HashSet;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use crate::Accent;

// One UTF-8 byte per token is the conservative fallback bound previously
// used on tokenizer initialization failure. Keep the budget without loading
// a full model-specific encoding table into the live caption process.
const REFERENCE_BYTES: usize = 480;
pub const BUILTIN_VERSION: &str = "gb4839-2025-reference-1";
const BUILTIN_DATA: &str = include_str!("../data/gb4839-2025-terms.tsv");
static ENTRIES: OnceLock<Vec<(&'static str, &'static str)>> = OnceLock::new();

#[derive(Clone, Default)]
pub struct PilotSettings {
    pub accent: Accent,
    pub version: String,
    pub terms: Vec<Term>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Term {
    pub product_zh: String,
    pub product_en: String,
    #[serde(default)]
    pub formulations: String,
    #[serde(default)]
    pub aliases: String,
    #[serde(default)]
    pub default_packing: String,
    #[serde(default)]
    pub region: String,
    #[serde(default)]
    pub source: String,
}

// These review cues provide unambiguous spellings for common confusions and
// trade language that the active-ingredient nomenclature table does not cover.
const CUES: &[(&str, &str, &str)] = &[
    ("氟虫腈", "Fipronil", "Fibronil"),
    ("草铵膦", "Glufosinate", ""),
    ("草甘膦", "Glyphosate", ""),
    ("可湿性粉剂", "WP", "wettable powder"),
    ("水分散粒剂", "WG", "water-dispersible granules"),
    ("可溶液剂", "SL", "soluble concentrate"),
    ("离子型", "ionic", ""),
    ("阴离子型", "anionic", ""),
    ("阳离子型", "cationic", ""),
    ("非离子型", "non-ionic", ""),
    ("表面活性剂", "surfactant", ""),
    ("成本、保险费加运费", "CIF", ""),
    ("船上交货", "FOB", ""),
    ("卡拉奇", "Karachi", ""),
];

fn catalog() -> &'static [(&'static str, &'static str)] {
    ENTRIES.get_or_init(|| {
        BUILTIN_DATA
            .lines()
            .skip(1)
            .filter_map(|row| {
                let (zh, rest) = row.split_once('\t')?;
                let (en, _) = rest.split_once('\t')?;
                Some((zh, en))
            })
            .collect()
    })
}

pub fn prepare_vocabulary() {
    let _ = catalog();
}

fn english_match(text: &str, name: &str) -> bool {
    let name = name.trim().to_lowercase();
    !name.is_empty()
        && text.match_indices(&name).any(|(start, match_)| {
            let is_part = |c: char| c.is_ascii_alphanumeric() || c == '-';
            !text[..start].chars().next_back().is_some_and(is_part)
                && !text[start + match_.len()..]
                    .chars()
                    .next()
                    .is_some_and(is_part)
        })
}

impl PilotSettings {
    pub(crate) fn guidance(&self, context: &str) -> (String, usize, usize, usize) {
        let history = context.to_lowercase();
        // Bounded priority buckets preserve customer order at each rank.
        let mut ranked: [Vec<&Term>; 4] = Default::default();
        let region = self.accent.region();
        for term in &self.terms {
            if !term.region.is_empty() && term.region != "general" && term.region != region {
                continue;
            }
            let relevant = !context.is_empty()
                && (english_match(&history, &term.product_en)
                    || (!term.product_zh.is_empty() && context.contains(&term.product_zh))
                    || term
                        .aliases
                        .split([',', ';', '，', '；'])
                        .any(|alias| english_match(&history, alias)));
            let rank = 2 * usize::from(!relevant) + usize::from(term.region != region);
            if ranked[rank].len() < 14 {
                ranked[rank].push(term);
            }
        }
        let regional: &[&str] = match self.accent {
            Accent::General => &[],
            Accent::Pakistan => &[
                "emamectin-benzoate",
                "imidacloprid",
                "chlorantraniliprole",
                "lambda-cyhalothrin",
            ],
            Accent::MiddleEast => &[
                "abamectin",
                "fipronil",
                "azoxystrobin",
                "acetamiprid",
                "thiamethoxam",
            ],
        };
        let mut guidance = self.accent.guidance().to_owned();
        guidance.push_str("\nReference spellings:\n");
        let mut selected = HashSet::new();
        let mut insert = |key: &str, zh: &str, hint: &str| {
            let canonical = key.to_lowercase();
            if selected.contains(&canonical) {
                return;
            }
            let mut line = format!("{key}={zh}");
            if !hint.is_empty() && guidance.len() + line.len() + hint.len() + 2 <= REFERENCE_BYTES {
                line.push(' ');
                line.push_str(hint);
            }
            if guidance.len() + line.len() < REFERENCE_BYTES {
                guidance.push_str(&line.replace(['\n', '\r'], " "));
                guidance.push('\n');
                selected.insert(canonical);
            }
        };
        let add_term = |term: &Term| format!("{} {}", term.aliases, term.formulations);
        for term in ranked[..2].iter().flatten() {
            insert(&term.product_en, &term.product_zh, add_term(term).trim());
        }
        if !history.is_empty() {
            for &(zh, en) in catalog() {
                if context.contains(zh) || english_match(&history, en) {
                    insert(en, zh, "");
                }
            }
        }
        for term in ranked[2..].iter().flatten().take(6) {
            insert(&term.product_en, &term.product_zh, add_term(term).trim());
        }
        for &(zh, en, alias) in CUES {
            insert(en, zh, alias);
        }
        for name in regional {
            if let Some((zh, en)) = catalog()
                .iter()
                .find(|(_, en)| en.eq_ignore_ascii_case(name))
            {
                insert(en, zh, "");
            }
        }
        let limit = guidance.len();
        let characters = guidance.chars().count();
        (guidance, selected.len(), characters, limit)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn built_in_names_are_referenced_and_selected_with_a_token_budget() {
        let names = catalog();
        assert!(names.len() >= 800);
        assert_eq!(
            names
                .iter()
                .map(|(_, en)| en.to_lowercase())
                .collect::<HashSet<_>>()
                .len(),
            names.len()
        );
        assert!(
            names
                .iter()
                .any(|(zh, en)| *zh == "吡唑醚菌酯" && en.eq_ignore_ascii_case("pyraclostrobin"))
        );
        let (prompt, _, _, tokens) =
            PilotSettings::default().guidance("Can you quote pyraclostrobin?");
        assert!(prompt.contains("吡唑醚菌酯"));
        assert_eq!(tokens, prompt.len());
        assert!(tokens <= REFERENCE_BYTES);
        assert!(!english_match("diammonium glyphosate-sodium", "glyphosate"));
    }
    #[test]
    #[ignore = "release profile microbenchmark with the maximum import size"]
    fn dictionary_selection() {
        use std::time::Instant;
        let terms = (0..15_000)
            .map(|i| Term {
                product_zh: format!("原料{i}"),
                product_en: format!("Component-{i}"),
                aliases: format!("vendor-{i}"),
                formulations: "dry".into(),
                region: "general".into(),
                default_packing: String::new(),
                source: String::new(),
            })
            .collect();
        let vocabulary = PilotSettings {
            terms,
            ..PilotSettings::default()
        };
        let begin = Instant::now();
        prepare_vocabulary();
        let preparation = begin.elapsed();
        let mut timings = Vec::new();
        let mut minimum = usize::MAX;
        for index in (14_950..15_000).rev() {
            let context = format!("Quote vendor-{index} please.");
            let begin = Instant::now();
            let (text, entries, _, _) = vocabulary.guidance(&context);
            timings.push(begin.elapsed().as_micros());
            assert!(text.contains(&format!("原料{index}")));
            minimum = minimum.min(entries);
        }
        timings.sort_unstable();
        println!(
            "dictionary_entries=15000 trials=50 preparation_ms={} p50_us={} p95_us={} minimum_references={}",
            preparation.as_millis(),
            timings[24],
            timings[47],
            minimum
        );
    }
}
