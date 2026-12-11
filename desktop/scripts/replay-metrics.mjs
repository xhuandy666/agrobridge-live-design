import fs from "node:fs";
import path from "node:path";
import { assembleInquiry, draftConfirmation, subtitleReview } from "../src/inquiry.ts";

process.umask(0o077);
const [directory, pcmPath] = process.argv.slice(2);
if (!directory || !pcmPath) {
  console.error("Usage: node scripts/replay-metrics.mjs <private-output-dir> <24kHz-mono-s16le.pcm>");
  process.exit(1);
}
const load = (file) => JSON.parse(fs.readFileSync(path.join(directory, file), "utf8"));
const write = (file, data) => fs.writeFileSync(path.join(directory, file), JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
const events = fs.readFileSync(path.join(directory, "events.jsonl"), "utf8")
  .trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
const run = load("run.json");
const frames = fs.readFileSync(pcmPath);
const frameSamples = 480;
const activeEnds = [];
for (let start = 0; start * 2 < frames.length; start += frameSamples) {
  const end = Math.min(start + frameSamples, frames.length / 2);
  let square = 0;
  for (let sample = start; sample < end; sample++) square += frames.readInt16LE(sample * 2) ** 2;
  if (Math.sqrt(square / (end - start)) >= 0.008 * 32768) activeEnds.push(end);
}
const captionsBySequence = new Map();
const requests = new Map();
const firstHanByRevision = new Map();
const gaps = [];
const sources = new Map();
const outcomes = new Map();
const outcomesByStatus = {};
const revisionKey = (event) => `${event.sequence}/${event.revision}`;
const counters = { requests: 0, usageResponses: 0, reconnects: 0, ready: 0 };
const usage = {};
const rtTimes = [];
let maxPending = 0;
let maxBufferedMs = 0;
for (const event of events) {
  if (event.type === "pilotCaption") {
    const key = revisionKey(event);
    if (!firstHanByRevision.has(key) && /\p{Script=Han}/u.test(event.text.replaceAll("[听不清]", ""))) {
      firstHanByRevision.set(key, event.atMs);
    }
    if (event.finalText) captionsBySequence.set(event.sequence, event);
  } else if (event.type === "sourceTranscript") {
    sources.set(revisionKey(event), event);
  } else if (event.type === "inquiryFields") {
    outcomes.set(revisionKey(event), event);
    outcomesByStatus[event.status] = (outcomesByStatus[event.status] ?? 0) + 1;
  } else if (event.type === "requested") {
    const list = requests.get(event.sequence) ?? [];
    list.push(event.atMs);
    requests.set(event.sequence, list);
    counters.requests += 1;
  } else if (event.type === "pilotGap") {
    gaps.push(event);
  } else if (event.type === "usage") {
    counters.usageResponses += 1;
    for (const [key, value] of Object.entries(event)) {
      if (key !== "type") usage[key] = (usage[key] ?? 0) + value;
    }
  } else if (event.type === "restored" || event.type === "ready") {
    counters.ready += 1;
  } else if (event.type === "recovery" && !event.switching) {
    counters.reconnects += 1;
  } else if (event.type === "transportRtt") {
    rtTimes.push(event.millis);
  } else if (event.type === "queue") {
    maxPending = Math.max(maxPending, event.pending);
    maxBufferedMs = Math.max(maxBufferedMs, event.bufferedMs);
  }
}
const lines = [...captionsBySequence.values()].sort((a, b) => a.sequence - b.sequence).map((line) => {
  const key = revisionKey(line);
  return {
    ...line, gap: false, english: sources.get(key)?.text ?? line.english ?? "",
    fields: outcomes.get(key)?.fields ?? line.fields ?? [],
    inquiryStatus: outcomes.get(key)?.status,
  };
});
const measure = lines.map((line) => {
  const key = revisionKey(line);
  const source = sources.get(key);
  const outcome = outcomes.get(key);
  const firstHan = firstHanByRevision.get(key);
  const request = (requests.get(line.sequence) ?? []).findLast((at) => at <= firstHan);
  const endSpeech = activeEnds.findLast((end) => end <= line.endSample && end > line.startSample);
  return {
    sequence: line.sequence,
    startMs: Math.round(line.startSample / 24),
    segmentEndMs: Math.round(line.endSample / 24),
    approximatedVoicedEndMs: endSpeech === undefined ? null : Math.round(endSpeech / 24),
    firstHanMs: firstHan ?? null,
    requestToFirstHanMs: request === undefined ? null : firstHan - request,
    voicedEndToFirstHanMs: endSpeech === undefined || firstHan === undefined ? null : firstHan - Math.round(endSpeech / 24),
    finalMs: line.atMs,
    sourceMs: source?.atMs ?? null,
    inquiryMs: outcome?.atMs ?? null,
    sourceToInquiryMs: source && outcome ? outcome.atMs - source.atMs : null,
    firstChineseToFinalMs: firstHan === undefined ? null : line.atMs - firstHan,
  };
});
function percentiles(values) {
  const numeric = values.filter((value) => value !== null && value >= 0).sort((a, b) => a - b);
  const p = (percent) => numeric[Math.ceil(numeric.length * percent) - 1] ?? null;
  return { sampleCount: numeric.length, p50: p(0.5), p95: p(0.95), min: numeric[0] ?? null, max: numeric.at(-1) ?? null };
}
const entries = assembleInquiry(lines, new Set());
let fieldsWithEvidence = 0;
let evidenceMismatches = 0;
for (const line of lines) {
  const sourceText = Buffer.from(line.english);
  for (const field of line.fields) {
    const location = field.source;
    if (!location) continue;
    fieldsWithEvidence += 1;
    if (location.sequence !== line.sequence || location.revision !== line.revision
        || location.startSample !== line.startSample || location.endSample !== line.endSample
        || sourceText.subarray(location.startByte, location.endByte).toString() !== field.evidence) {
      evidenceMismatches += 1;
    }
  }
}
const completion = {
  ...run,
  finalCaptions: lines.length,
  bilingualCaptions: lines.filter((line) => line.english.trim()).length,
  untranslatedPlaceholders: lines.filter((line) => /^\[听不清\][。！!？?…\s]*$/.test(line.text)).length,
  reviewFlags: lines.reduce((counts, line) => {
    const reason = subtitleReview(line);
    if (reason) counts[reason] = (counts[reason] ?? 0) + 1;
    return counts;
  }, {}),
  gapSegments: gaps.reduce((total, gap) => total + gap.sequence - gap.firstSequence + 1, 0),
  activeWindowSeconds: activeEnds.length * 0.02,
  sentAudioSeconds: run.audioSentSamples / 24000,
  ...counters,
  maxPending,
  maxBufferedMs,
  requestToFirstChineseMs: percentiles(measure.map((x) => x.requestToFirstHanMs)),
  voicedEndToFirstChineseMs: percentiles(measure.map((x) => x.voicedEndToFirstHanMs)),
  cutToFirstChineseMs: percentiles(measure.map((x) => x.firstHanMs === null ? null : x.firstHanMs - x.segmentEndMs)),
  firstChineseToFinalMs: percentiles(measure.map((x) => x.firstChineseToFinalMs)),
  sourceToInquiryMs: percentiles(measure.map((x) => x.sourceToInquiryMs)),
  inquiryCompletedAfterCaption: measure.filter((x) => x.inquiryMs > x.finalMs).length,
  independentSources: sources.size,
  inquiryOutcomes: outcomesByStatus,
  fieldsWithEvidence,
  evidenceMismatches,
  transportRttMs: percentiles(rtTimes),
  usage,
  finalizedFields: lines.reduce((count, line) => count + line.fields.length, 0),
  workbenchFields: entries.length,
  pendingFields: entries.filter((entry) => entry.status === "待确认").length,
};
write("metrics.json", completion);
write("captions.json", { lines, gaps, measure });
write("workbench.json", { entries, draft: draftConfirmation(entries) });
console.log(JSON.stringify(completion, null, 2));
if (evidenceMismatches) process.exitCode = 1;
