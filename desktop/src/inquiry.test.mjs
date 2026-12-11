import assert from "node:assert/strict";
import { test } from "node:test";
import { assembleInquiry, copyableLine, draftConfirmation, enrichLine, subtitleReview } from "./inquiry.ts";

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
