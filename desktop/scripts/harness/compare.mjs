import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { keyOf, percentiles } from "./metrics.mjs";
import { fieldScores } from "./quality.mjs";

const load = (folder, name) => JSON.parse(readFileSync(path.join(folder, name), "utf8"));

export function readReport(folder) {
  const metrics = load(folder, "metrics.json");
  const { measure } = load(folder, "captions.json");
  const quality = existsSync(path.join(folder, "quality.json")) ? load(folder, "quality.json") : null;
  const client = existsSync(path.join(folder, "client.json")) ? load(folder, "client.json") : null;
  return { metrics, measure, quality, client };
}

export function comparable(reports) {
  const { metrics: first, quality } = reports[0];
  for (const report of reports) {
    const { metrics: m, client } = report;
    if (!m.audioSha256 || m.status !== "completed" || !m.resource || m.resource.exitCode !== 0) {
      throw new Error("A completed metered run with its audio hash is required");
    }
    for (const key of ["audioSha256", "mode", "durationMs", "model", "fieldModel", "sourceModel", "team", "accent", "vocabulary"]) {
      if (first[key] !== m[key]) throw new Error("Different " + key);
    }
    for (const key of ["os", "release", "arch"]) {
      if (first.resource[key] !== m.resource[key]) throw new Error("Different runner " + key);
    }
    if (quality?.referenceSha256 !== report.quality?.referenceSha256) throw new Error("Different reference");
    if (client && (client.summary.audioSha256 !== m.audioSha256 || client.summary.hiddenFrames > 0
        || (m.eventSha256 && client.summary.eventSha256 !== m.eventSha256))) {
      throw new Error("Unmatched audio or hidden WebKit frames");
    }
    if (m.usd?.priceDate !== first.usd?.priceDate) throw new Error("Price tables differ");
    if (Boolean(client) !== Boolean(reports[0].client)) throw new Error("Measure both clients for comparison");
    if ((client?.summary.historySize ?? 0) !== (reports[0].client?.summary.historySize ?? 0)) {
      throw new Error("Different starting history sizes");
    }
    if (client) {
      for (const key of ["userAgent", "reducedMotion"]) {
        if (client.summary[key] !== reports[0].client.summary[key]) throw new Error("Different WebKit " + key);
      }
      const keys = new Set(report.measure.map(keyOf));
      if (client.summary.total !== report.measure.length || client.summary.eligible !== client.rows.length
          || (Number.isInteger(m.noChinese) && client.summary.eligible !== report.measure.length - m.noChinese)
          || new Set(client.rows.map((row) => row.key)).size !== client.rows.length
          || client.rows.some((row) => !keys.has(row.key))) {
        throw new Error("WebKit rows must cover each eligible revision exactly once");
      }
    }
  }
}

const mean = (values) => values.every(Number.isFinite) && values.length
  ? values.reduce((a, b) => a + b, 0) / values.length : null;
const sum = (values) => values.reduce((a, b) => a + b, 0);

function arm(reports) {
  const runs = reports.map((r) => r.metrics);
  if (new Set(runs.map((m) => m.resource.binarySha256)).size !== 1
      || new Set(runs.map((m) => m.workbenchHash)).size !== 1) throw new Error("Mixed versions inside one arm");
  const measures = reports.flatMap((r) => r.measure);
  const timing = {};
  for (const key of ["voicedEndToFirstHanMs", "voicedEndToReadableMs", "voicedEndToStableMs",
    "voicedEndToFinalMs", "cutDelayMs", "cutToCommitMs", "commitRoundTripMs", "commitToRequestMs",
    "writerDelayMs", "wireToAckMs", "requestToFirstHanMs", "sourceToInquiryMs"]) {
    timing[key] = percentiles(measures.map((row) => row[key]));
  }
  const quality = reports.map((r) => r.quality?.summary);
  let scored = null;
  if (quality.every(Boolean)) {
    const categories = {};
    const fieldGroups = {};
    for (const q of quality) {
      for (const [category, result] of Object.entries(q.categories)) {
        const counts = categories[category] ??= { hit: 0, total: 0 };
        counts.hit += result.hit;
        counts.total += result.total;
      }
      for (const [kind, result] of Object.entries(q.fieldsByKind ?? {})) {
        const counts = fieldGroups[kind] ??= { truePositive: 0, predictions: 0, references: 0 };
        for (const key of Object.keys(counts)) counts[key] += result[key];
      }
    }
    const totalOf = (key) => sum(quality.map((q) => q[key]));
    const fields = (key) => sum(quality.map((q) => q.fields[key]));
    scored = {
      turns: totalOf("turns"), noContent: totalOf("noContent"), extraSegments: totalOf("extraSegments"),
      splitTurns: totalOf("splitTurns"), mergedSegments: totalOf("mergedSegments"), repeatedCandidates: totalOf("repeatedCandidates"),
      categories, hit: sum(quality.map((q) => q.checkedPoints.hit)), total: sum(quality.map((q) => q.checkedPoints.total)),
      allChecksPassed: totalOf("allChecksPassed"), forbiddenDraftHits: totalOf("forbiddenDraftHits"),
      draftLines: totalOf("draftLines"), draftSpecificLines: totalOf("draftSpecificLines"),
      fields: fieldScores(fields("truePositive"), fields("predictions"), fields("references")),
      fieldsByKind: Object.fromEntries(Object.entries(fieldGroups).map(([kind, counts]) =>
        [kind, fieldScores(counts.truePositive, counts.predictions, counts.references)])),
      identifiers: quality.every((q) => q.identifiers)
        ? Object.fromEntries(Object.keys(quality[0].identifiers)
          .map((name) => [name, sum(quality.map((q) => q.identifiers[name]))])) : null,
    };
  }
  const clients = reports.map((r) => r.client).filter(Boolean);
  const clientTiming = {};
  if (clients.length) {
    if (clients.length !== reports.length || new Set(clients.map((c) => c.summary.clientSha256)).size > 1) {
      throw new Error("Missing or mixed clients in one arm");
    }
    for (const key of ["voicedEndToReadableMs", "voicedEndToFinalMs", "rendererReadableMs", "rendererFinalMs"]) {
      clientTiming[key] = percentiles(clients.flatMap((c) => c.rows.map((r) => r[key])));
    }
  }
  const averageStats = (getter) => mean(runs.map(getter));
  const sumStats = (getter) => sum(runs.map(getter));
  const meanValues = (key) => Object.fromEntries(Object.keys(runs[0][key])
    .map((name) => [name, averageStats((m) => m[key][name])]));
  return {
    runs: runs.length, binarySha256: runs[0].resource.binarySha256, workbenchHash: runs[0].workbenchHash,
    finalCaptions: measures.length, missingChinese: sumStats((m) => m.noChinese),
    gaps: sumStats((m) => m.gapSegments), duplicateFinals: sumStats((m) => m.anomalies.duplicateFinals),
    placeholders: sumStats((m) => m.untranslatedPlaceholders), missingSource: sumStats((m) => m.inquiryOutcomes.sourceUnavailable ?? 0),
    noOutcome: sumStats((m) => m.missingOutcomes ?? 0),
    unavailableExtractions: sumStats((m) => m.inquiryOutcomes.extractionUnavailable ?? 0),
    overloaded: sumStats((m) => m.inquiryOutcomes.overloaded ?? 0),
    pendingFields: sumStats((m) => m.pendingFields), workbenchFields: sumStats((m) => m.workbenchFields),
    missingSegments: sumStats((m) => m.anomalies.missingSequenceNumbers),
    evidenceErrors: sumStats((m) => m.evidenceMismatches + m.missingEvidence),
    reconnects: sumStats((m) => m.reconnects), immediateRequests: sumStats((m) => m.immediateRequests),
    meanCalls: meanValues("calls"), meanRealtimeTokens: meanValues("usage"), meanFieldTokens: meanValues("fieldTokens"),
    meanAudioSeconds: averageStats((m) => m.sentAudioSeconds), meanTranscriptionSeconds: averageStats((m) => m.transcriptionSeconds),
    meanUsd: averageStats((m) => m.usd.total), usdPerMinute: averageStats((m) => m.usd.perMinute),
    meteredRuns: runs.filter((m) => m.usd.complete).length, observedMeanUsd: averageStats((m) => m.usd.observed),
    reportedUsage: meanValues("reported"),
    meanCpuPct: averageStats((m) => m.resource.cpuPercentOneCore),
    meanPeakRssMiB: averageStats((m) => m.resource.peakRssBytes == null ? null : m.resource.peakRssBytes / 1048576),
    meanAudioUpdates: averageStats((m) => m.audioUpdates),
    timing, clientTiming, quality: scored,
    clientCoverage: clients.length ? {
      eligible: sum(clients.map((c) => c.summary.eligible)),
      observed: clientTiming.rendererReadableMs.sampleCount,
      observedFinal: clientTiming.rendererFinalMs.sampleCount,
      historySize: clients[0].summary.historySize ?? 0,
      clientSha256: clients[0].summary.clientSha256,
    } : null,
    networkRttPerRun: runs.map((m) => m.transportRttMs),
  };
}

export function align(report) {
  const client = new Map(report.client?.rows.map((row) => [row.key, row]));
  const bySequence = new Map(report.measure.map((row) => [row.sequence, row]));
  if (report.quality) return new Map(report.quality.rows.map((row) => {
    const one = !row.merged && row.sequences.length === 1 ? bySequence.get(row.sequences[0]) : null;
    const frame = one ? client.get(keyOf(one)) : null;
    // Carry the reference end (not the engine's estimated end) into the
    // matched frame comparison. A merge or split has no single frame owner.
    const add = (a, b) => Number.isFinite(a) && Number.isFinite(b) ? a + b : null;
    const finalMs = one && Number.isFinite(row.readableMs) && Number.isFinite(one.readableMs)
      ? row.readableMs + one.finalMs - one.readableMs : null;
    return [row.id, { ...row, clientReadableMs: add(row.readableMs, frame?.rendererReadableMs),
      clientFinalMs: add(finalMs, frame?.rendererFinalMs) }];
  }));
  return new Map(report.measure.filter((r) => Number.isFinite(r.startMs) && Number.isFinite(r.segmentEndMs))
    .map((row) => [row.startMs + "/" + row.segmentEndMs, {
      firstHanMs: row.voicedEndToFirstHanMs, readableMs: row.voicedEndToReadableMs, stableMs: row.voicedEndToStableMs,
      clientReadableMs: client.get(keyOf(row))?.voicedEndToReadableMs,
      clientFinalMs: client.get(keyOf(row))?.voicedEndToFinalMs,
    }]));
}

export function compare(reports) {
  if (reports.length < 2 || reports.length % 2 !== 0) throw new Error("Provide pairs of reports");
  comparable(reports);
  const before = reports.filter((_, i) => i % 2 === 0);
  const after = reports.filter((_, i) => i % 2 !== 0);
  const differences = { firstHanMs: [], readableMs: [], stableMs: [] };
  if (reports[0].client) Object.assign(differences, { clientReadableMs: [], clientFinalMs: [] });
  const coverage = Object.fromEntries(Object.keys(differences).map((key) => [key, { beforeOnly: 0, afterOnly: 0 }]));
  for (const [i, old] of before.entries()) {
    const prior = align(old);
    const next = align(after[i]);
    for (const key of new Set([...prior.keys(), ...next.keys()])) {
      for (const metric of Object.keys(differences)) {
        const original = prior.get(key)?.[metric];
        const changed = next.get(key)?.[metric];
        if (Number.isFinite(original) && Number.isFinite(changed)) differences[metric].push(changed - original);
        else if (Number.isFinite(original)) coverage[metric].beforeOnly++;
        else if (Number.isFinite(changed)) coverage[metric].afterOnly++;
      }
    }
  }
  const pairedDeltaMs = {};
  for (const [key, values] of Object.entries(differences)) {
    pairedDeltaMs[key] = { ...percentiles(values), faster: values.filter((v) => v < 0).length,
      slower: values.filter((v) => v > 0).length, ...coverage[key] };
  }
  const { model, sourceModel, fieldModel, accent, mode, durationMs, audioSha256 } = reports[0].metrics;
  const referenceSha256 = reports[0].quality?.referenceSha256 ?? null;
  const priceDate = reports[0].metrics.usd.priceDate;
  return { model, sourceModel, fieldModel, accent, mode, durationMs, audioSha256, referenceSha256,
    priceDate, before: arm(before), after: arm(after), pairedDeltaMs };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [, , output, ...folders] = process.argv;
  if (!output) throw new Error("Usage: node compare.mjs <output.json> <A1> <B1> [<A2> <B2> ...]");
  const comparison = compare(folders.map(readReport));
  writeFileSync(output, JSON.stringify(comparison, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify(comparison.pairedDeltaMs));
}
