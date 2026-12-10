use std::collections::HashSet;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use tiktoken_rs::CoreBPE;

use crate::Accent;

const PROMPT_TOKENS: usize = 480;
const CHARACTER_LIMIT: usize = 2_400;
pub const BUILTIN_VERSION: &str = "gb4839-2025-reference-1";
const BUILTIN_DATA: &str = include_str!("../data/gb4839-2025-terms.tsv");
static ENCODER: OnceLock<Option<CoreBPE>> = OnceLock::new();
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
    ("氟虫腈", "Fipronil", "Fibronil is a possible pronunciation"),
    ("草铵膦", "Glufosinate", "distinct from glyphosate"),
    ("草甘膦", "Glyphosate", "distinct from glufosinate"),
    ("可湿性粉剂", "WP", "wettable powder"),
    ("水分散粒剂", "WG", "water-dispersible granules"),
    ("可溶液剂", "SL", "soluble concentrate"),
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
    let _ = ENCODER.get_or_init(|| tiktoken_rs::o200k_base().ok());
}

fn count_tokens(text: &str) -> usize {
    // UTF-8 bytes are a conservative upper bound if the local encoding table
    // cannot initialize. This keeps reference data under the budget either way.
    ENCODER
        .get_or_init(|| tiktoken_rs::o200k_base().ok())
        .as_ref()
        .map_or_else(|| text.len(), |encoder| encoder.count_ordinary(text))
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
        let mut available: Vec<_> = self
            .terms
            .iter()
            .filter(|term| {
                term.region.is_empty()
                    || term.region == "general"
                    || term.region == self.accent.region()
            })
            .collect();
        available.sort_by_key(|term| {
            let relevant = english_match(&history, &term.product_en)
                || context.contains(&term.product_zh)
                || term
                    .aliases
                    .split([',', ';', '，', '；'])
                    .any(|alias| english_match(&history, alias));
            (!relevant, term.region != self.accent.region())
        });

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
        guidance.push_str("\nReference spellings only. Never copy candidate specifications into an inquiry unless explicitly heard:\n");
        let company_terms = available.into_iter().take(14).map(|term| {
            (
                term.product_en.as_str(),
                format!(
                    "{} | {} | {} | {}",
                    term.product_zh, term.product_en, term.aliases, term.formulations
                ),
            )
        });
        let context_matches = catalog()
            .iter()
            .filter(|(zh, en)| {
                context.contains(zh)
                    || english_match(&history, en)
                    || regional.iter().any(|name| en.eq_ignore_ascii_case(name))
            })
            .map(|(zh, en)| (*en, format!("{zh} | {en}")));
        let cues = CUES
            .iter()
            .map(|(zh, en, aliases)| (*en, format!("{zh} | {en} | {aliases}")));
        let mut count = 0;
        let mut tokens = count_tokens(&guidance);
        let mut characters = guidance.chars().count();
        let mut selected = HashSet::new();
        for (key, line) in company_terms.chain(cues).chain(context_matches) {
            let key = key.to_lowercase();
            let size = line.chars().count() + 1;
            if characters + size > CHARACTER_LIMIT || selected.contains(&key) {
                continue;
            }
            let offset = guidance.len();
            guidance.push_str(&line);
            guidance.push('\n');
            let updated_tokens = count_tokens(&guidance);
            if updated_tokens > PROMPT_TOKENS {
                guidance.truncate(offset);
                continue;
            }
            selected.insert(key);
            tokens = updated_tokens;
            characters += size;
            count += 1;
        }
        (guidance, count, characters, tokens)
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
        assert_eq!(tokens, count_tokens(&prompt));
        assert!(tokens <= PROMPT_TOKENS);
        assert!(!english_match("diammonium glyphosate-sodium", "glyphosate"));
    }
}
