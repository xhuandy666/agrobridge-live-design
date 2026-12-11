export const fieldLabels = {
  product: "品名", ingredient: "成分", concentration: "含量", formulation: "剂型",
  quantity: "数量", packaging: "包装", price: "价格", tradeTerm: "条款",
  port: "港口", document: "单证", sampleRequest: "样品需求",
} as const;

export type InquiryStatus = "completed" | "sourceUnavailable" | "overloaded" | "extractionUnavailable";
export type EvidenceLocation = {
  sequence: number;
  revision: number;
  startSample: number;
  endSample: number;
  startByte: number;
  endByte: number;
};

export type Field = {
  product: string;
  kind: keyof typeof fieldLabels;
  raw: string;
  value: string;
  unit: string;
  evidence: string;
  display?: string;
  uncertain: boolean;
  question: boolean;
  correction: boolean;
  conditional: boolean;
  polarity?: "affirmative" | "negative" | "ambiguous";
  source?: EvidenceLocation;
};

export type Line = {
  sequence: number;
  revision: number;
  startSample: number | null;
  endSample: number | null;
  text: string;
  english: string;
  fields: Field[];
  gap: boolean;
  finalText: boolean;
  inquiryStatus?: InquiryStatus;
};

export type LineEvidence = Pick<Line, "revision"> & Partial<Pick<Line, "english" | "fields" | "inquiryStatus">>;

const countWords = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const hanCounts = "零一二三四五六七八九十";
const numericTokens = /\d+(?:(?:[.,]\d+)+)?/g;
const zhCount = /([一二两三四五六七八九十])(?:个(?:样品|包装)|箱|盒|袋|包|瓶|桶|套|吨|公斤|千克|毫升|升|美元|欧元|英镑)/g;
const zhNegation = /不是|并非|不要|不需要|不能|不会|不含|没有|没问题|不包括|不适用|排除|除外|无需|不得/;
const enNegation = /\b(?:no|not|cannot|never|without|except|exclude[ds]?|reject[eds]*)\b|n['’]t\b/i;
const codeTokens = /\b(?:[A-Z]+[-/]?\d+[A-Z0-9/-]*|[A-Z]{2,8})\b/g;

export function subtitleReview(line: Line) {
  if (!line.finalText || line.gap) return "";
  const source = line.english.normalize("NFKC");
  if (!source) return line.inquiryStatus === "sourceUnavailable" ? "英文转写缺失" : "";
  const text = line.text.normalize("NFKC");
  const sourceNumbers = new Set([...source.matchAll(numericTokens)].map(([value]) => value.replaceAll(",", "")));
  const sourceWords = new Set(source.toLowerCase().match(/[a-z]+/g) ?? []);
  for (const [value, word] of countWords.entries()) {
    if (sourceWords.has(word)) sourceNumbers.add(String(value));
  }
  const numbers = [...text.matchAll(numericTokens)].map(([value]) => value.replaceAll(",", ""));
  for (const match of text.matchAll(zhCount)) {
    const count = match[1];
    const prior = text[match.index - 1] ?? "";
    if (!prior || !("零〇一二两三四五六七八九十百千万亿".includes(prior))) {
      numbers.push(String(count === "两" ? 2 : hanCounts.indexOf(count)));
    }
  }
  const sourceCodes = new Set(source.match(codeTokens));
  const chineseCodes = text.match(codeTokens) ?? [];
  if (numbers.some((value) => !sourceNumbers.has(value))
      || chineseCodes.some((code) => sourceCodes.size > 0 && !sourceCodes.has(code))
      || zhNegation.test(text) !== enNegation.test(source)
      || /^\[听不清\][。！!？?…\s]*$/.test(text)) return "译文待核对";
  return "";
}

export function copyableLine(line: Line) {
  const review = subtitleReview(line);
  const text = review ? `［${review}］${line.text}` : line.text;
  return [text, line.english].filter(Boolean).join("\n");
}

export function enrichLine(line: Line, evidence: LineEvidence): Line {
  if (line.gap || line.revision !== evidence.revision) return line;
  const enriched = { ...line, ...evidence };
  const safeHighlight = !subtitleReview(enriched);
  enriched.fields = enriched.fields.map((field) => ({
    ...field,
    display: safeHighlight && isFactual(field) && /^[A-Z]{1,12}[-/]?\d{1,12}[A-Z0-9/-]*$/.test(field.raw)
      && new RegExp(`(?<![A-Za-z0-9/-])${field.raw}(?![A-Za-z0-9/-])`).test(line.text)
      ? field.raw : field.display,
  }));
  return enriched;
}

export type Entry = {
  sequence: number;
  field: Field;
  status: "已提及" | "待确认" | "业务员已核对";
};

export type Accent = "general" | "pakistan" | "middleEast";
export type Call = {
  id: string;
  customer: string;
  source: string;
  beganAt: string;
  endedAt: string;
  accent: Accent;
  vocabulary: string;
  lines: Line[];
  inquiry: Entry[];
};

function productKey(field: Field) {
  return field.product.trim().toLocaleLowerCase();
}

export function entryId(entry: Entry) {
  const { field, sequence } = entry;
  return JSON.stringify([sequence, field.kind, productKey(field), field.value, field.evidence, field.polarity]);
}

export const isFactual = (field: Field) => Boolean(field.source)
  && (field.polarity ?? "affirmative") === "affirmative" && !field.uncertain && !field.question && !field.conditional;

export function assembleInquiry(lines: Line[], checked: Set<string>): Entry[] {
  const byProduct = new Map<string, Entry[]>();
  for (const line of lines) {
    if (!line.finalText || line.gap) continue;
    for (const field of line.fields) {
      if (!fieldLabels[field.kind]) continue;
      const product = productKey(field);
      const key = JSON.stringify([product, field.kind]);
      const fields = byProduct.get(key) ?? [];
      const factual = isFactual(field);
      let status: Entry["status"] = factual && product ? "已提及" : "待确认";
      const equivalent = fields.some((entry) => {
        const prior = entry.field;
        return prior.value.toLowerCase() === field.value.toLowerCase()
          && prior.unit.toLowerCase() === field.unit.toLowerCase()
          && prior.uncertain === field.uncertain && prior.question === field.question
          && prior.conditional === field.conditional
          && prior.polarity === field.polarity
          && (factual || prior.evidence === field.evidence);
      });
      if (field.correction && product && factual && ["quantity", "price", "concentration", "formulation"].includes(field.kind)) {
        const qualifiers = fields.filter(({ field: prior }) => !isFactual(prior));
        fields.splice(0, fields.length, ...qualifiers);
      } else if (equivalent) {
        continue;
      } else if (fields.some(({ field: prior }) => isFactual(prior))
          && ["quantity", "price", "concentration", "formulation"].includes(field.kind) && factual) {
        status = "待确认";
        for (const entry of fields) {
          if (isFactual(entry.field)) entry.status = "待确认";
        }
      }
      fields.push({ sequence: line.sequence, field, status });
      byProduct.set(key, fields);
    }
  }
  return [...byProduct.values()].flat().map((entry) => checked.has(entryId(entry))
    ? { ...entry, status: "业务员已核对" } : entry);
}

const englishLabels: Record<Field["kind"], string> = {
  product: "product name", ingredient: "active ingredient", concentration: "concentration and unit",
  formulation: "formulation", quantity: "quantity and unit", packaging: "packaging",
  price: "price and currency", tradeTerm: "trade term", port: "destination port", document: "document",
  sampleRequest: "sample request",
};

export function draftConfirmation(entries: Entry[]) {
  const items = entries.map(({ field, status }) => {
    const product = field.product ? ` for ${field.product}` : "";
    const subject = englishLabels[field.kind];
    if (!field.source || field.uncertain) {
      return `Could you confirm the ${subject}?`;
    }
    if (field.polarity === "negative" || field.polarity === "ambiguous") {
      return `Could you clarify this point? We heard “${field.evidence}”`;
    }
    if (field.question || field.conditional) {
      return `Could you clarify this point? We heard “${field.evidence}”`;
    }
    if (field.kind === "sampleRequest") {
      return field.product
        ? `Could you confirm this sample request? We heard “${field.evidence}”`
        : `Could you confirm which products you would like samples for? We heard “${field.evidence}”`;
    }
    if (status === "待确认") {
      if (!field.product) return `Could you confirm the ${subject} and which product it refers to?`;
      return `Could you confirm the ${subject}${product}?`;
    }
    const value = (field.kind === "price" ? field.raw : [field.value, field.unit].filter(Boolean).join(" ")).replace(/[.!?]$/, "");
    if (field.kind === "product" && field.product.toLowerCase() === value.toLowerCase()) {
      return `Could you confirm the product name “${field.product}”?`;
    }
    return `Please confirm the ${subject}${product}: ${value}.`;
  });
  return [...new Set(items)].join("\n");
}
