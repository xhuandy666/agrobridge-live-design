import { meaningful, hasChinese } from "../../src/legibility.ts";
export { meaningful, hasChinese };
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const rates = JSON.parse(readFileSync(new URL("./prices.json", import.meta.url), "utf8"));

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const keyOf = (event) => `${event.sequence}/${event.revision ?? 1}`;
const minus = (end, start) => Number.isFinite(end) && Number.isFinite(start) ? end - start : null;

export function percentiles(values) {
  const ordered = values.filter(Number.isFinite).sort((a, b) => a - b);
  const p = (q) => ordered[Math.ceil(ordered.length * q) - 1] ?? null;
  return { sampleCount: ordered.length, p50: p(0.50), p95: p(0.95), min: ordered[0] ?? null, max: ordered.at(-1) ?? null };
}

function segmentTimes(stream, line, stages, source, result) {
  const final = meaningful(line.text);
  const translated = hasChinese(final);
  const first = stream.find((e) => hasChinese(e.text));
  const prefix = [...final].slice(0, 4).join("");
  const lastUnreadable = stream.findLastIndex((e) => {
    if (!translated || (!e.finalText && [...final].length < 4)) return true;
    const candidate = meaningful(e.text);
    return !hasChinese(candidate) || !candidate.startsWith(prefix);
  });
  const readable = stream[lastUnreadable + 1];
  const change = stream.findLastIndex((e) => e.text !== line.text);
  const stable = translated ? stream[change + 1]?.atMs : null;
  return {
    sequence: line.sequence, revision: line.revision, startMs: line.startSample == null ? null : line.startSample / 24,
    segmentEndMs: line.endSample == null ? null : line.endSample / 24,
    commitQueuedMs: stages.commitQueued ?? null, commitAcceptedMs: stages.commitAccepted ?? null,
    commitWrittenMs: stages.commitWritten ?? null,
    requestedMs: stages.requested ?? null, responseCreatedMs: stages.responseCreated ?? null,
    rawFirstHanMs: first?.atMs ?? null,
    firstHanMs: translated ? first?.atMs ?? null : null, readableMs: readable?.atMs ?? null,
    stableMs: stable ?? null, finalMs: line.atMs, sourceMs: source?.atMs ?? null,
    inquiryRequestMs: stages.inquiryRequest ?? null, inquiryMs: result?.atMs ?? null,
  };
}

export function activity(pcm, threshold = 0.008) {
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1 || !pcm.length || pcm.length % 2) {
    throw new Error("Expected a non-empty 16-bit PCM and an RMS threshold in (0, 1]");
  }
  const ends = [];
  for (let offset = 0; offset < pcm.length; offset += 960) {
    const end = Math.min(offset + 960, pcm.length);
    let square = 0;
    for (let i = offset; i < end; i += 2) square += pcm.readInt16LE(i) ** 2;
    if (Math.sqrt(square * 2 / (end - offset)) >= threshold * 32768) ends.push(end / 2);
  }
  return ends;
}

export function analyze(events, pcm) {
  const streams = new Map();
  const captions = new Map();
  const sources = new Map();
  const results = new Map();
  const stages = new Map();
  const attempts = new Map();
  const gaps = [];
  const anomalies = { duplicateFinals: 0, lateDeltas: 0, missingSequenceNumbers: 0 };
  const times = (key) => {
    if (!stages.has(key)) stages.set(key, {});
    return stages.get(key);
  };
  for (let e of events) {
    if (e.type === "caption") {
      const request = attempts.get(e.sequence)?.at(-1);
      const start = request?.vadStartMs;
      const end = request?.vadEndMs;
      e = { ...e, type: "pilotCaption", revision: 1,
        startSample: Number.isFinite(start) ? start * 24 : null,
        endSample: Number.isFinite(end) ? Math.min(pcm.length / 2, end * 24) : null };
    }
    if (e.type === "gap") e = { ...e, type: "pilotGap", firstSequence: e.sequence };
    const key = keyOf(e);
    if (e.type === "pilotCaption") {
      const prior = captions.get(e.sequence);
      if (prior && e.revision <= prior.revision) {
        if (e.finalText) anomalies.duplicateFinals++;
        else anomalies.lateDeltas++;
        continue;
      }
      if (!streams.has(key)) streams.set(key, []);
      streams.get(key).push(e);
      if (e.finalText) captions.set(e.sequence, e);
    } else if (e.type === "pilotTiming") times(key)[e.stage] = e.atMs;
    else if (e.type === "sourceTranscript") sources.set(key, e);
    else if (e.type === "inquiryFields") results.set(key, e);
    else if (e.type === "pilotGap") gaps.push(e);
    else if (e.type === "requested") {
      // Older logs lacked revision numbers. Use the last attempt before the matching response.
      if (!attempts.has(e.sequence)) attempts.set(e.sequence, []);
      attempts.get(e.sequence).push(e);
    }
  }
  const lines = [...captions.values()].sort((a, b) => a.sequence - b.sequence).map((line) => {
    const key = keyOf(line);
    return { ...line, gap: false, english: sources.get(key)?.text ?? line.english ?? "",
      fields: results.get(key)?.fields ?? line.fields ?? [], inquiryStatus: results.get(key)?.status };
  });
  const activeEnds = activity(pcm);
  let cursor = 0;
  const measure = lines.map((line) => {
    const key = keyOf(line);
    const stages = times(key);
    const stream = streams.get(key);
    const request = attempts.get(line.sequence)?.findLast((e) =>
      (e.revision == null || e.revision === line.revision) && e.atMs <= stream[0].atMs);
    stages.requested = request?.atMs;
    const time = segmentTimes(stream, line, stages, sources.get(key), results.get(key));
    while (cursor < activeEnds.length && activeEnds[cursor] <= line.endSample) cursor++;
    const end = activeEnds[cursor - 1];
    const voicedEndMs = Number.isFinite(line.startSample) && Number.isFinite(line.endSample)
      && end > line.startSample && end <= line.endSample ? end / 24 : null;
    return { ...time,
      approximatedVoicedEndMs: voicedEndMs,
      requestToFirstHanMs: minus(time.firstHanMs, time.requestedMs),
      voicedEndToFirstHanMs: minus(time.firstHanMs, voicedEndMs),
      voicedEndToReadableMs: minus(time.readableMs, voicedEndMs),
      voicedEndToStableMs: minus(time.stableMs, voicedEndMs),
      voicedEndToFinalMs: minus(time.finalMs, voicedEndMs),
      cutDelayMs: minus(time.segmentEndMs, voicedEndMs),
      cutToCommitMs: minus(time.commitQueuedMs, time.segmentEndMs),
      commitRoundTripMs: minus(time.commitAcceptedMs, time.commitQueuedMs),
      writerDelayMs: minus(time.commitWrittenMs, time.commitQueuedMs),
      wireToAckMs: minus(time.commitAcceptedMs, time.commitWrittenMs),
      commitToRequestMs: minus(time.requestedMs, time.commitQueuedMs),
      acceptedToRequestMs: minus(time.requestedMs, time.commitAcceptedMs),
      cutToFirstChineseMs: minus(time.firstHanMs, time.segmentEndMs),
      sourceToInquiryMs: minus(time.inquiryMs, time.sourceMs),
      firstChineseToFinalMs: minus(time.finalMs, time.firstHanMs),
    };
  });
  const last = Math.max(lines.at(-1)?.sequence ?? 0, ...[...attempts.keys()].slice(-1), gaps.at(-1)?.sequence ?? 0);
  for (let n = 1; n <= last; n++) {
    if (!captions.has(n) && !gaps.some((g) => g.firstSequence <= n && g.sequence >= n)) anomalies.missingSequenceNumbers++;
  }
  return { lines, gaps, measure, activeWindowSeconds: activeEnds.length * 0.02, anomalies };
}

export function evidenceCheck(lines) {
  let fieldsWithEvidence = 0;
  let evidenceMismatches = 0;
  let missingEvidence = 0;
  for (const line of lines) {
    const bytes = Buffer.from(line.english);
    for (const field of line.fields) {
      const s = field.source;
      if (!s) { missingEvidence++; continue; }
      fieldsWithEvidence++;
      if (s.sequence !== line.sequence || s.revision !== line.revision || s.startSample !== line.startSample
          || s.endSample !== line.endSample || !Number.isInteger(s.startByte) || !Number.isInteger(s.endByte)
          || s.startByte < 0 || s.endByte <= s.startByte || s.endByte > bytes.length
          || bytes.subarray(s.startByte, s.endByte).toString() !== field.evidence) evidenceMismatches++;
    }
  }
  return { fieldsWithEvidence, evidenceMismatches, missingEvidence };
}

export function cost(events, run) {
  const usage = {};
  const calls = { realtime: 0, transcription: 0, inquiry: 0 };
  const totals = { realtime: 0, transcription: 0, inquiry: 0 };
  const reported = { realtime: 0, transcription: 0, inquiry: 0 };
  const fieldTokens = { input: 0, output: 0, cached: 0 };
  let seconds = 0;
  for (const e of events) {
    if (e.type === "requested") calls.realtime++;
    if (e.type === "pilotTiming" && e.stage === "commitQueued") calls.transcription++;
    if (e.type === "pilotTiming" && e.stage === "inquiryRequest") calls.inquiry++;
    if (e.type === "usage") {
      for (const key of ["input", "output", "cached", "audioInput", "textInput", "cachedAudio", "cachedText", "audioOutput", "textOutput"]) {
        usage[key] = (usage[key] ?? 0) + (e[key] ?? 0);
      }
      if (e.textInput + e.audioInput === e.input && e.textOutput + e.audioOutput === e.output
          && e.cachedAudio + e.cachedText === e.cached) reported.realtime++;
    }
    if (e.type === "serviceUsage" && e.service === "transcription" && Number.isFinite(e.seconds)) {
      reported.transcription++;
      seconds += e.seconds;
    }
    if (e.type === "serviceUsage" && e.service === "inquiry" && Number.isFinite(e.input) && Number.isFinite(e.output)) {
      reported.inquiry++;
      for (const key of Object.keys(fieldTokens)) fieldTokens[key] += e[key] ?? 0;
    }
  }
  const rt = rates[run.model];
  const asr = rates[run.sourceModel];
  const field = rates[run.fieldModel];
  const bill = (count, pricing) => ((count.input - count.cached) * pricing.input
    + count.cached * pricing.cached + count.output * pricing.output) / 1e6;
  if (rt && usage.input != null) {
    for (const group of ["audio", "text"]) {
      totals.realtime += bill({ input: usage[group + "Input"], output: usage[group + "Output"],
        cached: group === "audio" ? usage.cachedAudio : usage.cachedText }, rt[group]);
    }
  }
  if (asr) totals.transcription = seconds * asr.minute / 60;
  if (field) totals.inquiry = bill(fieldTokens, field);
  const complete = Boolean((!run.status || run.status === "completed") && rt && (run.mode === "cloud" || (asr && field)) && run.schemaVersion >= 2 && !run.team
    && Object.keys(calls).every((kind) => calls[kind] === reported[kind]));
  const observed = Object.values(totals).reduce((sum, value) => sum + value, 0);
  return { usage, fieldTokens, transcriptionSeconds: seconds, calls, reported,
    usd: { ...totals, complete, observed, total: complete ? observed : null,
      perMinute: complete && run.durationMs ? observed * 60000 / run.durationMs : null, priceDate: rates.asOf } };
}

export function metrics(events, analysis, run) {
  const { lines, gaps, measure, anomalies, activeWindowSeconds } = analysis;
  const outcomes = {};
  const counts = {};
  let maxPending = 0;
  let maxBufferedMs = 0;
  let totalRecovery = 0;
  const rtt = [];
  const transportIssues = {};
  for (const e of events) {
    counts[e.type] = (counts[e.type] ?? 0) + 1;
    if (e.type === "inquiryFields") outcomes[e.status] = (outcomes[e.status] ?? 0) + 1;
    if (e.type === "transportRtt") rtt.push(e.millis);
    if (e.type === "transportIssue") transportIssues[e.code] = (transportIssues[e.code] ?? 0) + 1;
    if (e.type === "recovery" && !e.switching) totalRecovery++;
    if (e.type === "queue") {
      maxPending = Math.max(maxPending, e.pending);
      maxBufferedMs = Math.max(maxBufferedMs, e.bufferedMs);
    }
  }
  const summary = {};
  for (const [name, key] of Object.entries({
    voicedEndToFirstChineseMs: "voicedEndToFirstHanMs", voicedEndToReadableMs: "voicedEndToReadableMs",
    voicedEndToStableMs: "voicedEndToStableMs", voicedEndToFinalMs: "voicedEndToFinalMs",
    cutDelayMs: "cutDelayMs", cutToCommitMs: "cutToCommitMs", commitRoundTripMs: "commitRoundTripMs",
    writerDelayMs: "writerDelayMs", wireToAckMs: "wireToAckMs",
    commitToRequestMs: "commitToRequestMs", acceptedToRequestMs: "acceptedToRequestMs",
    cutToFirstChineseMs: "cutToFirstChineseMs", requestToFirstChineseMs: "requestToFirstHanMs",
    firstChineseToFinalMs: "firstChineseToFinalMs", sourceToInquiryMs: "sourceToInquiryMs",
  })) summary[name] = percentiles(measure.map((row) => row[key]));
  return {
    ...run, ...summary, ...cost(events, run), ...evidenceCheck(lines), anomalies,
    finalCaptions: lines.length,
    bilingualCaptions: lines.filter((line) => line.english.trim()).length,
    untranslatedPlaceholders: lines.filter((line) => !meaningful(line.text)).length,
    noChinese: lines.filter((line) => !hasChinese(line.text)).length,
    gapSegments: gaps.reduce((n, gap) => n + gap.sequence - gap.firstSequence + 1, 0),
    activeWindowSeconds, sentAudioSeconds: run.audioSentSamples / 24000,
    requests: counts.requested ?? 0, usageResponses: counts.usage ?? 0,
    recoverySignals: totalRecovery, reconnects: counts.restored ?? 0,
    immediateRequests: measure.filter((m) => m.acceptedToRequestMs != null && m.acceptedToRequestMs < 0).length,
    ready: (counts.ready ?? 0) + (counts.restored ?? 0),
    maxPending, maxBufferedMs, transportRttMs: percentiles(rtt), transportIssues,
    inquiryCompletedAfterCaption: measure.filter((x) => x.inquiryMs > x.finalMs).length,
    independentSources: counts.sourceTranscript ?? 0, inquiryOutcomes: outcomes,
    missingOutcomes: run.mode === "cloud" ? null : lines.filter((line) => !line.inquiryStatus).length,
    finalizedFields: lines.reduce((n, line) => n + line.fields.length, 0),
  };
}
