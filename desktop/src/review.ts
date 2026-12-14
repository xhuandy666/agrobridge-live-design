import type { Line } from "./inquiry";

const wordValues = new Map<string, number>();
"zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ")
  .forEach((s, i) => wordValues.set(s, i));
"twenty thirty forty fifty sixty seventy eighty ninety".split(" ").forEach((s, i) => wordValues.set(s, (i + 2) * 10));
const scales = new Map([["thousand", 1e3], ["million", 1e6], ["lakh", 1e5], ["crore", 1e7]]);
const digits = "零一二三四五六七八九";
const powers: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000, 亿: 1e8 };

function chineseNumber(text: string): string {
  const [integer, fraction] = text.replaceAll("两", "二").replaceAll("〇", "零").split("点");
  if (!/[十百千万亿]/.test(integer)) {
    return [...integer].map((c) => digits.indexOf(c)).join("") + decimal(fraction);
  }
  let total = 0, group = 0, digit = 0;
  for (const char of integer) {
    const power = powers[char];
    if (!power) digit = digits.indexOf(char);
    else if (power < 10000) { group += (digit || 1) * power; digit = 0; }
    else { total += (group + digit) * power; group = digit = 0; }
  }
  return String(total + group + digit) + decimal(fraction);
}

function decimal(fraction?: string) {
  return fraction ? "." + [...fraction].map((c) => digits.indexOf(c)).join("") : "";
}

// Canonicalization is only for comparison. Neither a transcript nor a
// translation may overwrite the other when their evidence disagrees.
function englishNumbers(source: string) {
  const parts = source.toLowerCase().match(/[a-z]+|\d+(?:[.,]\d+)*|[$€£¥%/]|[^\s-]/g) ?? [];
  const output: string[] = [];
  let total = 0, group = 0, active = false;
  const flush = () => {
    if (active) output.push(String(total + group));
    total = group = 0;
    active = false;
  };
  for (const [i, part] of parts.entries()) {
    const value = wordValues.get(part);
    const scale = scales.get(part.replace(/s$/, ""));
    if (value !== undefined) {
      if (active && group % 10 !== 0) flush();
      group += value;
      active = true;
    } else if (part === "hundred" && active) group *= 100;
    else if (scale && active) { total += group * scale; group = 0; }
    else if (part === "and" && active && group >= 100 && wordValues.has(parts[i + 1])) continue;
    else {
      flush();
      output.push(part);
    }
  }
  flush();
  return output.join(" ");
}

const unitGroups: [string, RegExp][] = [
  ["kg", /^(?:kg[s]?|kilos?|kilograms?|公斤|千克)/i],
  ["tonne", /^(?:metric\s+tons?|tonnes?|tons?|mt\b|吨)/i],
  ["ml", /^(?:ml\b|millilit(?:er|re)s?|毫升)/i],
  ["l", /^(?:lit(?:er|re)s?|l\b|升)/i],
  ["gram", /^(?:grams?|g\b|克)/i],
  ["box", /^(?:boxes|box\b|cartons?|cases?|箱|盒)/i],
  ["bag", /^(?:bags?|sacks?|sachets?|袋)/i],
  ["bottle", /^(?:bottles?|瓶)/i],
  ["drum", /^(?:drums?|barrels?|桶)/i],
  ["pack", /^(?:pack(?:s|ets?|ages?)?\b|个?包装|包)/i],
  ["percent", /^(?:percent|per cent|%)/i],
  ["usd", /^(?:dollars?|usd\b|美元|美金)/i],
  ["eur", /^(?:euros?|eur\b|欧元)/i],
];

// Physical measures, currencies and concentrations must survive in both
// directions. Containers may be expressed as a classifier plus a noun.
const explicitUnits = new Set(["kg", "tonne", "ml", "l", "gram", "percent", "usd", "eur"]);

function quantities(text: string) {
  const numbers = new Set<string>();
  const measures = new Set<string>();
  let hasExplicitUnit = false;
  for (const item of text.matchAll(/\d+(?:,\d{3})*(?:\.\d+)?/g)) {
    const amount = item[0].replaceAll(",", "").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
    numbers.add(amount);
    const suffix = text.slice(item.index + item[0].length).trimStart();
    const before = text.slice(0, item.index).trimEnd();
    const prefix = /(?:\$|\busd)$/i.test(before) ? "usd" : /(?:€|\beur)$/i.test(before) ? "eur"
      : before.endsWith("百分之") ? "percent" : null;
    const unit = prefix ?? unitGroups.find(([, pattern]) => pattern.test(suffix))?.[0];
    if (unit) {
      measures.add(amount + "/" + unit);
      if (explicitUnits.has(unit)) hasExplicitUnit = true;
    }
  }
  return { numbers, measures, hasExplicitUnit };
}

function codes(text: string) {
  return new Set((text.match(/\b(?:[A-Za-z]{1,10}[-/]?\d+[A-Za-z0-9/-]*|[A-Z]{2,8})\b/g) ?? [])
    .map((code) => code.replaceAll("-", "").toUpperCase())
    .filter((code) => !/^(?:OK|USD|EUR|KG|ML|MT|US)$/.test(code)));
}

function disagreement(left: Set<string>, right: Set<string>) {
  return left.size !== right.size || [...left].some((token) => !right.has(token));
}

const sourceNegation = /\b(?:no|not|cannot|never|without|except|exclude[ds]?|reject(?:ed|s)?)\b|n['’]t\b/i;
const translatedNegation = /不(?:是|要|需要|能|会|含|包括|适用|接受|想|愿|得|必|同意|允许|可)|并非|没有|没问题|排除|除外|无需|别发|别寄|禁止|拒绝|暂缓|尚未|还没|还未/;
const prohibition = /\b(?:do not|don['’]t|must not|never)\b/i;
const results = new WeakMap<Line, string>();

// Only parse a single explicitly labelled identifier. Decimal prices, ranges,
// two alternatives and free-standing letter sequences are deliberately excluded.
export function labelledIdentifier(line: Line) {
  if (!line.finalText || line.gap) return null;
  const labels = [...line.english.matchAll(/\b(?:model|grade|part|stock|item|serial|batch|product|reference|catalog(?:ue)?|sku)(?:\s+(?:number|no\.?|code|id))?\s*(?:is\b|[:#])?\s+/gi)];
  if (labels.length !== 1) return null;
  const label = labels[0];
  const tail = line.english.slice(label.index + label[0].length).trim().replace(/[.?!]+$/, "");
  const parts = tail.match(/^([A-Z](?:[ .]?[A-Z]){0,6})[ -]?(\d(?:[ -]?\d){1,11}|[a-zA-Z]+(?:[ -][a-zA-Z]+){1,11})$/);
  if (!parts) return null;
  const prefix = parts[1].replace(/[ .]/g, "");
  const digits = parts[2].split(/[ -]/).map((word) => {
    if (/^\d+$/.test(word)) return word;
    const digit = wordValues.get(word.toLowerCase());
    return digit != null && digit < 10 ? String(digit) : "";
  });
  if (digits.includes("")) return null;
  const code = prefix + digits.join("");
  return { code, start: label.index + label[0].length };
}

function identifierPattern(code: string) {
  // The input is constrained to ASCII letters and digits by labelledIdentifier.
  // Allow typographical spaces and hyphens inside a code, not extra digits.
  return new RegExp("(?<![A-Z0-9/])" + [...code].join("[ -]*") + "(?![A-Z0-9/])", "i");
}

export function identifierHint(line: Line): string | null {
  const id = labelledIdentifier(line);
  return id && !identifierPattern(id.code).test(line.text.normalize("NFKC")) ? id.code : null;
}

function review(line: Line) {
  let source = line.english.normalize("NFKC");
  if (!source) return line.inquiryStatus === "sourceUnavailable" ? "英文转写缺失" : "";
  let text = line.text.normalize("NFKC");
  if (/^\[听不清\][。！!？?…\s]*$/.test(text)) return "译文待核对";
  const label = labelledIdentifier(line);
  if (label) {
    const pattern = identifierPattern(label.code);
    if (!pattern.test(text)) return "译文待核对";
    // Compare the remaining speech separately. Letter groups can be words
    // in English, and separated digits should not become unrelated amounts.
    source = line.english.slice(0, label.start).normalize("NFKC");
    text = text.replace(pattern, " ");
  }
  if (sourceNegation.test(source) !== translatedNegation.test(text)) return "译文待核对";
  if (prohibition.test(source) && /尚未|还没|还未|仍未/.test(text)) return "译文待核对";
  if (/\b(?:if|unless|provided that)\b/i.test(source) && !/如果|假如|除非|只要|若|一旦|才|的话|条件|通过.*后/.test(text)) return "译文待核对";
  // Compare complete monetary amounts when one side uses a decimal and
  // the other speaks the major and minor units separately.
  const money = (_: string, major: string, unit: string, minor: string) =>
    major + "." + minor.padStart(2, "0") + " " + unit;
  const original = quantities(englishNumbers(source)
    .replace(/(\d+) (dollars?|euros?) (?:and )?(\d{1,2}) cents?\b/g, money));
  // “零件” is a component noun. A weekday alone is not a count.
  const measurable = text.replaceAll("零件", "部件")
    .replace(/(\d+)\s*(美元|美金)\s*(\d{1,2})\s*美分/g, money)
    .replace(/(\d+)\s*(欧元)\s*(\d{1,2})\s*欧分/g, money)
    .replace(/百分之([零〇一二两三四五六七八九十百千万亿]+(?:点[零〇一二三四五六七八九]+)?)/g,
      (_, number) => chineseNumber(number) + "%");
  const chinese = quantities(measurable.replace(
    /[零〇一二两三四五六七八九十百千万亿]+(?:点[零〇一二三四五六七八九]+)?(?=个?(?:箱|盒|袋|包|桶|公斤|千克|毫升|升|克|吨|美元|欧元|瓶|套|件|样品|卷|台))/g,
    (number, offset) => offset > 0 && /\d/.test(measurable[offset - 1]) ? number : chineseNumber(number),
  ));
  if (disagreement(original.numbers, chinese.numbers) || original.hasExplicitUnit !== chinese.hasExplicitUnit
      || (original.measures.size && chinese.measures.size && disagreement(original.measures, chinese.measures))) {
    return "译文待核对";
  }
  const spoken = codes(source);
  const translated = codes(text);
  if (translated.size && spoken.size && disagreement(translated, spoken)) return "译文待核对";
  return "";
}

export function subtitleReview(line: Line) {
  if (!line.finalText || line.gap) return "";
  const cached = results.get(line);
  if (cached !== undefined) return cached;
  const reason = review(line);
  results.set(line, reason);
  return reason;
}
