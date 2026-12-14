import assert from "node:assert/strict";
import { test } from "node:test";
import { assembleInquiry, entryId, copyableLine, draftConfirmation, enrichLine, subtitleReview } from "./inquiry.ts";
import { identifierHint } from "./review.ts";

const line = (text, english, fields = []) => ({
  sequence: 1, revision: 2, text, english, fields, gap: false, finalText: true,
  startSample: 0, endSample: 48000,
});
const field = (overrides = {}) => ({
  product: "QX-98", kind: "quantity", raw: "5 drums", value: "5", unit: "drums", polarity: "affirmative",
  evidence: "We need 5 drums of QX-98.", uncertain: false, question: false, correction: false, conditional: false,
  source: { sequence: 1, revision: 2, startSample: 0, endSample: 48000, startByte: 0, endByte: 24 },
  ...overrides,
});

test("a conflicting labelled code shows a second reading without editing the caption", () => {
  const conflict = line("零件编号是 VR791。", "The part number is V R seven nine two.");
  assert.equal(identifierHint(conflict), "VR792");
  assert.equal(subtitleReview(conflict), "译文待核对");
  assert.equal(conflict.text, "零件编号是 VR791。");
  assert.equal(subtitleReview({ ...conflict, text: "零件编号是 VR792。" }), "");
  assert.equal(identifierHint(line("请买6袋。", "Supply six bags.")), null);
  assert.equal(identifierHint(line("批号为 ST-067。", "The batch code is ST067.")), null);
  assert.equal(subtitleReview(line("批号为 N O 2-0 6。", "The batch code is NO two zero six.")), "");
  assert.equal(subtitleReview(line("批号为 N O 2-0 6，寄 9 箱。", "The batch code is NO two zero six.")), "译文待核对");
  assert.equal(subtitleReview(line("编号是 ST067/2。", "The serial number is ST067.")), "译文待核对");
  assert.equal(identifierHint(line("型号为 XR91。", "The model number is XR11 or XR91.")), null);
  assert.equal(identifierHint(line("订单八箱。", "The order is eight cartons.")), null);
  assert.equal(identifierHint(line("零件号是 RP-3。", "The part number is RP3.20 per box.")), null);
});

test("late evidence enriches a final caption only at the same revision", () => {
  const final = line("需要样品。", "");
  assert.equal(enrichLine(final, { revision: 1, english: "stale" }), final);
  const gap = { ...final, gap: true };
  assert.equal(enrichLine(gap, { revision: 2, english: "late" }), gap);
  const enriched = enrichLine(final, { revision: 2, english: "Send a sample." });
  assert.equal(enriched.english, "Send a sample.");
  assert.equal(enriched.text, final.text);
  assert.equal(enriched.finalText, true);
});

test("keeps unsupported facts and historical fields out of draft assertions", () => {
  const fields = [
    field(),
    field({ value: "13", raw: "13 drums", uncertain: true }),
    field({ value: "99", raw: "99 drums", source: undefined }),
    field({ kind: "sampleRequest", raw: "send a sample", value: "send a sample", unit: "",
      product: "", evidence: "Could you send a sample?", question: true }),
    field({ kind: "formulation", raw: "WDG", value: "WDG", unit: "",
      evidence: "We do not use WDG.", polarity: "negative" }),
  ];
  const draft = draftConfirmation(assembleInquiry([line("", "", fields)], new Set()));
  assert.match(draft, /5 drums/);
  assert.doesNotMatch(draft, /13|99|sample request: .*\d/);
  assert.match(draft, /Do not use WDG/i);
  assert.doesNotMatch(draft, /Please confirm the formulation/);
});

test("marks unsupported Chinese counts, model codes and polarity without delaying the stream", () => {
  const noQuantity = line("发两个包装。", "Please send samples.");
  assert.equal(subtitleReview(noQuantity), "译文待核对");
  assert.equal(subtitleReview({ ...noQuantity, finalText: false }), "");
  assert.match(copyableLine(noQuantity), /^［译文待核对］/);
  assert.equal(subtitleReview(line("发两箱。", "Send two cases.")), "");
  assert.equal(subtitleReview(line("QX-98 不是这个用途。", "For this purpose, use QX-98.")), "译文待核对");
  assert.equal(subtitleReview(line("QX-98 不适用。", "We do not use QX-98.")), "");
  assert.equal(subtitleReview(line("发 RX-98。", "Send QX-98.")), "译文待核对");
  assert.equal(subtitleReview(line("发 CT。", "Send RC.")), "译文待核对");
  assert.equal(subtitleReview(line("没问题。", "No problem.")), "");
  assert.equal(subtitleReview(line("[听不清]", "Check the product name.")), "译文待核对");
  assert.equal(subtitleReview({ ...line("好的。", ""), inquiryStatus: "sourceUnavailable" }), "英文转写缺失");
});

test("both directions of a count or unit conflict downgrade fields and keep risky quotes out of drafts", () => {
  const risk = field({ kind: "sampleRequest", product: "", raw: "send samples",
    evidence: "Can you send the samples in three boxes?", question: true });
  const mismatch = line("能寄样品吗？", risk.evidence, [risk]);
  assert.equal(subtitleReview(mismatch), "译文待核对");
  const entries = assembleInquiry([mismatch], new Set());
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, "待确认");
  assert.doesNotMatch(draftConfirmation(entries), /three|3|boxes/i);
  assert.equal(subtitleReview(line("要八公斤。", "We need eight tonnes.")), "译文待核对");
  assert.equal(subtitleReview(line("要二十六公斤。", "We need twenty-six kilograms.")), "");
  assert.equal(subtitleReview(line("要三百吨。", "We need three hundred tonnes.")), "");
  assert.equal(subtitleReview(line("百分之十一点五。", "11.5 percent.")), "");
  assert.equal(subtitleReview(line("星期三", "Wednesday")), "");
  assert.equal(subtitleReview(line("要12箱。", "We need twelve boxes.")), "");
  assert.equal(subtitleReview(line("请发货。", "If approved, please ship.")), "译文待核对");
});

test("a later incomplete correction suspends stale numbers without changing other products", () => {
  const first = line("需要 5 桶 QX-98。", "We need 5 drums of QX-98.", [field()]);
  const second = { ...line("更正为8桶。", "Correction, make that 8 drums.",
    [field({ value: "8", raw: "8 drums", correction: true, product: "", evidence: "Correction, make that 8 drums." })]),
    sequence: 2, startSample: 48000 };
  const entries = assembleInquiry([first, second], new Set());
  assert.equal(entries.length, 2);
  assert.equal(entries[0].status, "待确认");
  assert.doesNotMatch(draftConfirmation(entries), /5 drums|8 drums/);
});

test("spelling questions keep only corroborated labels and never copy an inferred amount", () => {
  const product = field({ kind: "product", raw: "LT-728", product: "LT-728", value: "LT-728", unit: "",
    evidence: "The model is LT-728.", uncertain: true, question: false });
  const both = line("型号是 LT-728。", "The model is LT-728.", [product]);
  const entries = assembleInquiry([both], new Set());
  assert.match(draftConfirmation(entries, [both]), /verify.*LT-728/);
  assert.doesNotMatch(draftConfirmation(entries, [{ ...both, text: "型号是 LT-738。" }]), /LT-728|LT-738/);
  assert.doesNotMatch(draftConfirmation(entries, [{ ...both, revision: 9 }]), /LT-728/);
});

test("negation mood and monetary comparisons preserve real disagreements", () => {
  assert.equal(subtitleReview(line("我们不愿接受这个条款。", "We do not accept this condition.")), "");
  assert.equal(subtitleReview(line("订单尚未取消。", "Do not cancel the order.")), "译文待核对");
  assert.equal(subtitleReview(line("总价为12美元5美分。", "The total price is $12.05.")), "");
  assert.equal(subtitleReview(line("总价为12美元50美分。", "The total price is $12.05.")), "译文待核对");
  assert.equal(subtitleReview(line("每件4.75欧元。", "Four euros and seventy-five cents per unit.")), "");
});

test("an explicit withdrawal supersedes an earlier checked number only for that product", () => {
  const first = line("要五桶。", "We need 5 drums.", [field({ evidence: "We need 5 drums." })]);
  const other = { ...line("另要七桶。", "Also seven drums.", [
    field({ product: "glass", raw: "seven drums", value: "seven", evidence: "Also seven drums." }),
  ]), sequence: 2 };
  const withdraw = { ...line("不要五桶。", "Do not send five drums.", [
    field({ polarity: "negative", evidence: "Do not send five drums." }),
  ]), sequence: 3 };
  const checked = new Set(assembleInquiry([first], new Set()).map(entryId));
  const changed = assembleInquiry([first, other, withdraw], checked);
  assert.equal(changed.find((item) => item.sequence === 1).status, "待确认");
  const draft = draftConfirmation(changed);
  assert.doesNotMatch(draft, /Please confirm.*5 drums/);
  assert.match(draft, /Please confirm.*glass.*seven drums/);
});

test("a measure lost or introduced in translation is not a verified number", () => {
  for (const [text, original] of [
    ["要72。", "We need 72 kilograms."],
    ["要72升。", "We need 72."],
    ["价格是17。", "The price is $17."],
    ["浓度是3。", "The concentration is 3 percent."],
    ["寄48毫升。", "Send 48 grams."],
  ]) assert.equal(subtitleReview(line(text, original)), "译文待核对");
  assert.equal(subtitleReview(line("交付40个玻璃瓶。", "Deliver 40 bottles.")), "");
  assert.equal(subtitleReview(line("需要72公斤。", "We need 72 kilograms.")), "");
  const request = field({ raw: "5 kg", unit: "kg", evidence: "We need 5 kg." });
  const correct = line("需要5公斤。", request.evidence, [request]);
  const checked = new Set(assembleInquiry([correct], new Set()).map(entryId));
  assert.equal(assembleInquiry([correct], checked)[0].status, "业务员已核对");
  const changed = assembleInquiry([{ ...correct, text: "需要5。" }], checked);
  assert.equal(changed[0].status, "待确认");
  assert.doesNotMatch(draftConfirmation(changed), /5 kg/);
});

test("an unfinished condition carries once, without crossing time gaps or a dropped turn", () => {
  const lead = line("如果你们可以", "If you can.", []);
  const next = { ...line("请寄5桶。", "Please send 5 drums.", [
    field({ evidence: "Please send 5 drums." }),
  ]), sequence: 2, startSample: 48_000, endSample: 96_000 };
  const [dependent] = assembleInquiry([lead, next], new Set());
  assert.ok(dependent.field.conditional);
  assert.equal(dependent.status, "待确认");
  assert.equal(assembleInquiry([{ ...lead, gap: true }, next], new Set())[0].field.conditional, false);
  assert.equal(assembleInquiry([lead, { ...next, startSample: 76_800 }], new Set())[0].field.conditional, false);
  assert.equal(assembleInquiry([lead, { ...next, sequence: 3 }], new Set())[0].field.conditional, false);
});

test("an isolated name remains visible until it is checked or explicitly requested", () => {
  for (const product of ["Cobalt blue", "Orchid", "River stone"]) {
    const name = field({ kind: "product", product, raw: product, value: product, unit: "", evidence: product });
    const bare = line("一句描述。", product + ".", [name]);
    const entries = assembleInquiry([bare], new Set());
    assert.equal(entries.length, 1);
    assert.equal(entries[0].field.value, product);
    assert.equal(entries[0].status, "待确认");
    assert.equal(draftConfirmation(entries, [bare]), "");
    const checked = assembleInquiry([bare], new Set([entryId(entries[0])]));
    assert.ok(draftConfirmation(checked, [bare]).includes(product));
    const request = { ...line("我们想订货。", "Please quote " + product + ".", [name]), sequence: 2 };
    const confirmed = assembleInquiry([bare, request], new Set());
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0].sequence, 2);
    assert.ok(draftConfirmation(confirmed, [bare, request]).includes(product));
    assert.ok(draftConfirmation(assembleInquiry([{ ...bare, text: "名称 " + product }], new Set())).includes(product));
  }
});
