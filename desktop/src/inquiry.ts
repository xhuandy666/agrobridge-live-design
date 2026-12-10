export const fieldLabels = {
  product: "品名", ingredient: "成分", concentration: "含量", formulation: "剂型",
  quantity: "数量", packaging: "包装", price: "价格", tradeTerm: "条款",
  port: "港口", document: "单证",
} as const;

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
};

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
  return JSON.stringify([sequence, field.kind, productKey(field), field.value, field.evidence]);
}

export function assembleInquiry(lines: Line[], checked: Set<string>): Entry[] {
  const byProduct = new Map<string, Entry[]>();
  for (const line of lines) {
    if (!line.finalText || line.gap) continue;
    for (const field of line.fields) {
      if (!fieldLabels[field.kind]) continue;
      const product = productKey(field);
      const key = JSON.stringify([product, field.kind]);
      const fields = byProduct.get(key) ?? [];
      let status: Entry["status"] = field.uncertain || !product || field.question || field.conditional ? "待确认" : "已提及";
      const factual = !field.uncertain && !field.question && !field.conditional;
      const equivalent = fields.some((entry) => {
        const prior = entry.field;
        return prior.value.toLowerCase() === field.value.toLowerCase()
          && prior.unit.toLowerCase() === field.unit.toLowerCase()
          && prior.uncertain === field.uncertain && prior.question === field.question
          && prior.conditional === field.conditional
          && (!field.question && !field.conditional || prior.evidence === field.evidence);
      });
      if (field.correction && product && factual && ["quantity", "price", "concentration", "formulation"].includes(field.kind)) {
        const qualifiers = fields.filter(({ field: prior }) => prior.question || prior.conditional);
        fields.splice(0, fields.length, ...qualifiers);
      } else if (equivalent) {
        continue;
      } else if (fields.some(({ field: prior }) => !prior.question && !prior.conditional)
          && ["quantity", "price", "concentration", "formulation"].includes(field.kind) && factual) {
        status = "待确认";
        for (const entry of fields) {
          if (!entry.field.question && !entry.field.conditional) entry.status = "待确认";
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
};

export function draftConfirmation(entries: Entry[]) {
  const items = entries.map(({ field, status }) => {
    const product = field.product ? ` for ${field.product}` : "";
    const subject = englishLabels[field.kind];
    if (field.question || field.conditional) {
      return `Could you clarify this point${product}: “${field.evidence}”?`;
    }
    if (status === "待确认") {
      if (!field.product) return `Which product does “${field.evidence}” refer to, and could you confirm the ${subject}?`;
      return `Could you confirm the ${subject}${product} (we heard “${field.raw}”)?`;
    }
    const value = field.unit ? `${field.value} ${field.unit}` : field.value;
    return `Please confirm the ${subject}${product}: ${value}.`;
  });
  return [...new Set(items)].join("\n");
}
