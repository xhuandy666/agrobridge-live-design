import assert from "node:assert/strict";
import { test } from "node:test";
import { activity, analyze, cost, evidenceCheck, meaningful, metrics, percentiles } from "./metrics.mjs";
import { retime } from "./thresholds.mjs";
import { assignTurns, score } from "./quality.mjs";
import { align, comparable, compare } from "./compare.mjs";
import { renderReport } from "./report.mjs";

const pcm = Buffer.alloc(48000, 21);
const event = (text, atMs, finalText = false, revision = 1) => ({
  type: "pilotCaption", text, atMs, sequence: 1, revision, finalText, startSample: 0, endSample: 24000,
});

test("partial markers, dropped attempts and late deltas cannot fabricate a measurement", () => {
  const events = [
    event("旧输出", 1050), event("[听", 1100, false, 2), event("[听不清]", 1200, true, 2),
    event("已过期", 1300, false, 2),
  ];
  const result = analyze(events, pcm);
  assert.equal(result.measure[0].firstHanMs, null);
  assert.equal(result.measure[0].readableMs, null);
  assert.equal(result.anomalies.lateDeltas, 1);
  assert.equal(meaningful("[听不清]，"), "");
  assert.equal(metrics(events, result, { audioSentSamples: 24000 }).untranslatedPlaceholders, 1);
});

test("distinguishes first character, stable visible prefix, last edit and completion", () => {
  const events = [event("这", 1100), event("这是第一", 1250), event("这是第二", 1300),
    event("这是第二句。", 1350), event("这是第二句。", 1380, true)];
  const row = analyze(events, pcm).measure[0];
  assert.deepEqual([row.voicedEndToFirstHanMs, row.voicedEndToReadableMs,
    row.voicedEndToStableMs, row.voicedEndToFinalMs], [100, 300, 350, 380]);
  assert.equal(percentiles([null, -120, 20, 10, 100]).sampleCount, 4);
});

test("each provider has its own usage unit, missing usage cannot become zero cost", () => {
  const run = { model: "gpt-realtime-2.1-mini", sourceModel: "gpt-transcribe", fieldModel: "gpt-5.4-nano",
    schemaVersion: 2, durationMs: 60000 };
  const events = [
    { type: "requested" }, { type: "pilotTiming", stage: "commitQueued" },
    { type: "pilotTiming", stage: "inquiryRequest" },
    { type: "usage", input: 20, audioInput: 10, textInput: 10, output: 5,
      cachedAudio: 2, cachedText: 4, cached: 6, audioOutput: 0, textOutput: 5 },
    { type: "serviceUsage", service: "transcription", seconds: 60 },
  ];
  assert.equal(cost(events, run).usd.total, null);
  events.push({type: "serviceUsage", service: "inquiry", input: 20, output: 5, cached: 10});
  const bill = cost(events, run);
  assert.equal(bill.usd.complete, true);
  assert.ok(Math.abs(bill.usd.total - (0.0045 + (80 + 0.6 + 3.6 + 0.24 + 12 + 2 + 0.2 + 6.25) / 1e6)) < 1e-9);
});

test("UTF-8 bounds and missing evidence fail independently", () => {
  const source = { sequence: 1, revision: 1, startSample: 0, endSample: 24000, startByte: 3, endByte: 4 };
  const lines = [{ ...event("货", 1, true), english: "货A", fields: [
    { evidence: "A", source }, { evidence: "A", source: { ...source, endByte: 999 } }, { evidence: "A" },
  ] }];
  assert.deepEqual(evidenceCheck(lines), { fieldsWithEvidence: 2, evidenceMismatches: 1, missingEvidence: 1 });
});

test("merges cannot earn duplicate credit and skipped references remain in recall", () => {
  const cases = [
    { id: "one", startSample: 0, endSample: 13000, checks: [["meaning", "订单"]], fields: [{ kind: "quantity", value: "4" }] },
    { id: "two", startSample: 16000, endSample: 24000, checks: [["meaning", "发货"]], fields: [{ kind: "product", value: "film" }] },
  ];
  const field = { kind: "quantity", value: "4" };
  const lines = [{ ...event("订单", 1250, true), fields: [field, field] }];
  assert.deepEqual(assignTurns(cases, lines).merged, [1]);
  const quality = score({ cases }, { lines, measure: [] }, { draft: "" });
  assert.equal(quality.summary.fields.precision, 0.5);
  assert.equal(quality.summary.fields.recall, 0.5);
  assert.equal(quality.summary.noContent, 1);
  assert.equal(quality.summary.firstHanMs.sampleCount, 0);
});

test("CJK placeholders and a transient matching prefix cannot make a revision look stable", () => {
  const events = [event("可以按时", 1100), event("无法按时", 1150), event("可以按时发货", 1240),
    event("可以按时发货", 1250, true)];
  assert.equal(analyze(events, pcm).measure[0].readableMs, 1240);
});

test("a mismatched model, PCM, OS or reference invalidates comparison", () => {
  const m = { audioSha256: "abc", status: "completed", mode: "pilot",
    model: "gpt-realtime-2.1-mini", sourceModel: "gpt-transcribe", fieldModel: "gpt-5.4-nano",
    resource: { exitCode: 0, os: "Darwin", arch: "arm64" } };
  const sample = { metrics: m, quality: { referenceSha256: "verified" } };
  assert.doesNotThrow(() => comparable([sample, sample]));
  for (const change of [{ audioSha256: "new" }, { model: "different" }, { fieldModel: "different" },
    { mode: "cloud" }, { resource: { ...m.resource, arch: "x86_64" } }]) {
    assert.throws(() => comparable([sample, { ...sample, metrics: { ...m, ...change } }]));
  }
  assert.throws(() => comparable([sample, { metrics: m, quality: { referenceSha256: "new" } }]));
});

test("matched WebKit measurements retain the labelled endpoint, revision and missing coverage", () => {
  const measure = [{ sequence: 1, revision: 2, startMs: 0, segmentEndMs: 1050, readableMs: 1200, finalMs: 1250 }];
  const metrics = { audioSha256: "fixed", status: "completed", noChinese: 0, resource: { exitCode: 0 } };
  const client = { summary: { audioSha256: "fixed", total: 1, eligible: 1, reducedMotion: false },
    rows: [{ key: "1/2", rendererReadableMs: 30, rendererFinalMs: 25, voicedEndToReadableMs: 230 }] };
  const utterance = { id: "one", sequences: [1], readableMs: 190 };
  const sample = { metrics, measure, client, quality: { rows: [utterance] } };
  assert.doesNotThrow(() => comparable([sample, sample]));
  assert.equal(align(sample).get("one").clientReadableMs, 220);
  assert.equal(align(sample).get("one").clientFinalMs, 265);
  assert.equal(align({ ...sample, quality: null }).get("0/1050").clientReadableMs, 230);
  const merged = { ...sample, quality: { rows: [{ ...utterance, merged: true }] } };
  assert.equal(align(merged).get("one").clientReadableMs, null);
  assert.throws(() => comparable([sample, { ...sample, client: { ...client, rows: [{ key: "1/1" }] } }]));
  assert.throws(() => comparable([sample, { ...sample, client: { ...client, rows: [],
    summary: { ...client.summary, eligible: 0 } } }]));
  assert.throws(() => comparable([sample, { ...sample, client: { ...client,
    summary: { ...client.summary, reducedMotion: true } } }]));
});

test("offline reports include the unmatched side and incomplete billing without exposing a transcript", () => {
  const run = { audioSha256: "same", status: "completed", durationMs: 1000, audioSentSamples: 24000,
    mode: "pilot", model: "gpt-realtime-2.1-mini", sourceModel: "gpt-transcribe", fieldModel: "gpt-5.4-nano",
    schemaVersion: 2, resource: { exitCode: 0, cpuPercentOneCore: 1, peakRssBytes: 1024 },
    pendingFields: 0, workbenchFields: 0 };
  function report(text) {
    const events = [{ type: "requested", sequence: 1, atMs: 1000 }, event(text, 1350, true)];
    const result = analyze(events, pcm);
    return { metrics: metrics(events, result, run), measure: result.measure };
  }
  const result = compare([report("[听不清]"), report("机密例句")]);
  assert.equal(result.before.meanUsd, null);
  assert.equal(result.after.timing.voicedEndToFirstHanMs.p50, 350);
  assert.equal(result.pairedDeltaMs.firstHanMs.afterOnly, 1);
  assert.equal(result.pairedDeltaMs.firstHanMs.sampleCount, 0);
  const rendered = renderReport(result);
  assert.match(rendered, /不全，已观测/);
  assert.match(rendered, /缺少逐句标注/);
  assert.doesNotMatch(rendered, /机密例句|NaN|undefined/);
});

test("a higher RMS threshold cannot borrow a voiced window from the previous segment", () => {
  const audio = Buffer.alloc(1920);
  for (let offset = 0; offset < audio.length; offset += 2) audio.writeInt16LE(offset < 960 ? 800 : 300, offset);
  const report = {
    measure: [{ startMs: 20, segmentEndMs: 40, firstHanMs: 400, readableMs: 410, finalMs: 480, sequence: 2, revision: 1 }],
    client: { rows: [{ key: "2/1", rendererReadableMs: 23, rendererFinalMs: 35 }] },
  };
  const typical = retime(report, activity(audio));
  const quiet = retime(report, activity(audio, 0.016));
  assert.equal(typical.measure[0].voicedEndToFirstHanMs, 360);
  assert.equal(typical.client.rows[0].voicedEndToReadableMs, 393);
  assert.equal(quiet.measure[0].voicedEndToFirstHanMs, null);
  assert.equal(quiet.client.rows[0].voicedEndToFinalMs, null);
  assert.equal(quiet.client.rows[0].rendererFinalMs, 35);
  assert.throws(() => activity(audio, -1));
});
