import { labelledIdentifier, subtitleReview } from "./review.ts";
export { subtitleReview };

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
  // New evidence or a withdrawal can invalidate a check made earlier in the call.
  return JSON.stringify([sequence, field.kind, productKey(field), field.value, field.unit, field.evidence,
    field.polarity, field.source?.revision, field.question, field.conditional, field.correction, field.uncertain]);
}

export const isFactual = (field: Field) => Boolean(field.source)
  && (field.polarity ?? "affirmative") === "affirmative" && !field.uncertain && !field.question && !field.conditional;

const correctable = new Set<Field["kind"]>(["quantity", "price", "concentration", "formulation"]);

// A bare noun on a segment boundary can be part of a description. Keep it in
// the workbench, but require corroboration before quoting it as a product.
function isolatedName(line: Line, field: Field) {
  if (field.kind !== "product" || line.fields.length !== 1 || !line.english) return false;
  const words = (s: string) => s.normalize("NFKC").toLowerCase()
    .replace(/[^a-z0-9]+/g, " ").trim();
  const name = words(field.raw);
  return !!name && name === words(line.english) && !(" " + words(line.text) + " ").includes(" " + name + " ");
}

export function assembleInquiry(lines: Line[], checked: Set<string>): Entry[] {
  const byProduct = new Map<string, Entry[]>();
  let previous: Line | undefined;
  for (const line of lines) {
    if (!line.finalText || line.gap) { previous = undefined; continue; }
    const connected = previous && previous.sequence + 1 === line.sequence && previous.endSample !== null
      && line.startSample !== null && line.startSample - previous.endSample < 24000;
    const continuedCondition = connected && previous && /\b(?:if|unless) (?:we|you|they|it)(?: have| can| are| is)?[,.… ]*$/i.test(previous.english);
    const review = line.fields.length ? subtitleReview(line) : "";
    for (const candidate of line.fields) {
      const field = review || continuedCondition
        ? { ...candidate, uncertain: candidate.uncertain || !!review, conditional: candidate.conditional || !!continuedCondition }
        : candidate;
      if (!fieldLabels[field.kind]) continue;
      const product = productKey(field);
      const key = JSON.stringify([product, field.kind]);
      const fields = byProduct.get(key) ?? [];
      const factual = isFactual(field);
      let status: Entry["status"] = factual && product && !isolatedName(line, field) ? "已提及" : "待确认";
      const equivalent = fields.find((entry) => {
        const prior = entry.field;
        return prior.value.toLowerCase() === field.value.toLowerCase()
          && prior.unit.toLowerCase() === field.unit.toLowerCase()
          && prior.uncertain === field.uncertain && prior.question === field.question
          && prior.conditional === field.conditional
          && prior.polarity === field.polarity
          && (factual || prior.evidence === field.evidence);
      });
      const withdrawal = field.polarity === "negative" && product && !field.question && !field.conditional;
      if (withdrawal || (field.correction && correctable.has(field.kind) && (!product || !factual))) {
        // A withdrawal or incomplete correction can invalidate an earlier
        // amount even after a salesperson previously checked it.
        for (const prior of byProduct.values()) {
          for (const entry of prior) {
            if (!isFactual(entry.field)) continue;
            if (!(withdrawal && field.kind === "product") && entry.field.kind !== field.kind) continue;
            if (withdrawal && field.kind !== "product" && (entry.field.value.toLowerCase() !== field.value.toLowerCase()
                || entry.field.unit.toLowerCase() !== field.unit.toLowerCase())) continue;
            if (product ? productKey(entry.field) === product : connected && entry.sequence === previous?.sequence) {
              entry.field = { ...entry.field, uncertain: true };
              entry.status = "待确认";
            }
          }
        }
      }
      if (field.correction && product && factual && correctable.has(field.kind)) {
        const qualifiers = fields.filter(({ field: prior }) => !isFactual(prior));
        fields.splice(0, fields.length, ...qualifiers);
      } else if (equivalent) {
        if (field.kind === "product" && status === "已提及" && equivalent.status === "待确认") {
          Object.assign(equivalent, { sequence: line.sequence, field, status });
        }
        continue;
      } else if (fields.some(({ field: prior }) => isFactual(prior))
          && correctable.has(field.kind) && factual) {
        status = "待确认";
        for (const entry of fields) {
          if (isFactual(entry.field)) entry.status = "待确认";
        }
      }
      fields.push({ sequence: line.sequence, field, status });
      byProduct.set(key, fields);
    }
    previous = line;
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

// For a doubtful name, ask about a literal spelling only when it is present
// independently in both channels. Never promote a code to a quantity.
function confirmedSpelling(field: Field, line: Line | undefined) {
  if (!line || line.gap || !field.source || field.source.sequence !== line.sequence
      || field.source.revision !== line.revision || !field.evidence || !line.english.includes(field.evidence) || subtitleReview(line)
      || field.polarity !== "affirmative" || field.conditional || field.question
      || !["product", "formulation"].includes(field.kind)) return "";
  const codes = (text: string) => text.match(/(?<![A-Za-z0-9/-])(?:[A-Z]{2,8}|[A-Z]{1,10}[-/]?\d+[A-Z0-9/-]*)(?![A-Za-z0-9/-])/g) ?? [];
  const identifier = labelledIdentifier(line);
  if (identifier && identifier.code === field.value) return field.value;
  const original = new Set(codes(line.english));
  const translated = new Set(codes(line.text));
  const names = codes(field.raw).filter((value) => original.has(value) && translated.has(value)
    && !/^(USD|EUR|GBP|KG|MT|ML|OK|US)$/.test(value));
  return [...new Set(names)].join(", ");
}

export function draftConfirmation(entries: Entry[], lines: Line[] = []) {
  const bySequence = new Map(lines.map((line) => [line.sequence, line]));
  const spellings = new Set<string>();
  const items = entries.map(({ sequence, field, status }) => {
    const product = field.product ? ` for ${field.product}` : "";
    const subject = englishLabels[field.kind];
    if (!field.source || field.uncertain) {
      const spelling = confirmedSpelling(field, bySequence.get(sequence));
      if (spelling) {
        for (const name of spelling.split(", ")) spellings.add(name);
        return "";
      }
      return `Could you confirm the ${subject}?`;
    }
    if (field.polarity === "negative" || field.polarity === "ambiguous" || field.question || field.conditional) {
      return `Could you clarify this point? We heard “${field.evidence}”`;
    }
    if (field.kind === "sampleRequest") {
      return field.product
        ? `Could you confirm this sample request? We heard “${field.evidence}”`
        : `Could you confirm which products you would like samples for? We heard “${field.evidence}”`;
    }
    if (status === "待确认") {
      if (field.kind === "product" && field.product && isFactual(field)) return "";
      if (!field.product && ["port", "tradeTerm", "document"].includes(field.kind)) {
        return `Could you confirm the ${subject} “${field.raw.replace(/[.!?]$/, "")}”?`;
      }
      if (!field.product) return `Could you confirm the ${subject} and which product it refers to?`;
      return `Could you confirm the ${subject}${product}?`;
    }
    const value = (field.kind === "price" ? field.raw : [field.value, field.unit].filter(Boolean).join(" ")).replace(/[.!?]$/, "");
    if (field.kind === "product" && field.product.toLowerCase() === value.toLowerCase()) {
      return `Could you confirm the product name “${field.product}”?`;
    }
    return `Please confirm the ${subject}${product}: ${value}.`;
  });
  if (spellings.size) items.push(`Could you verify the spelling of “${[...spellings].join('”, “')}”?`);
  return [...new Set(items.filter(Boolean))].join("\n");
}
