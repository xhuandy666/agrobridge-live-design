use serde::{Deserialize, Serialize};

use crate::Accent;

pub const PROMPT_CHARS: usize = 2_400;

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

// Seed entries in the design's examples. Additional entries need business review.
const SEED: &[(&str, &str, &str)] = &[
    ("氟虫腈", "Fipronil", "Fibronil"),
    ("草铵膦", "Glufosinate", ""),
    ("草甘膦", "Glyphosate", ""),
    ("可湿性粉剂", "WP", "wettable powder"),
    ("水分散粒剂", "WG", "water-dispersible granules"),
    ("可溶液剂", "SL", "soluble concentrate"),
    ("成本、保险费加运费", "CIF", ""),
    ("装船交货", "FOB", ""),
    ("卡拉奇", "Karachi", ""),
];

impl PilotSettings {
    pub(crate) fn guidance(&self, context: &str) -> (String, usize, usize) {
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
            let name = term.product_en.to_lowercase();
            (
                !history.contains(&name) && !context.contains(&term.product_zh),
                term.region != self.accent.region(),
            )
        });

        let mut guidance = String::from(self.accent.guidance());
        guidance.push_str("\nReference spellings only. Never copy candidate specifications into an inquiry unless explicitly heard:\n");
        let candidates = SEED
            .iter()
            .map(|(zh, en, aliases)| format!("{zh} | {en} | {aliases}"))
            .chain(available.iter().map(|term| {
                format!(
                    "{} | {} | {} | {}",
                    term.product_zh, term.product_en, term.aliases, term.formulations
                )
            }));
        let mut count = 0;
        let mut characters = guidance.chars().count();
        for line in candidates {
            let size = line.chars().count() + 1;
            if characters + size > PROMPT_CHARS {
                continue;
            }
            characters += size;
            guidance.push_str(&line);
            guidance.push('\n');
            count += 1;
        }
        (guidance, count, characters)
    }
}
