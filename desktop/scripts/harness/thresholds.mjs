// Check whether a different estimate of the end of speech changes a conclusion.
// This never changes production cuts, discards captions or calls a service.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compare, readReport } from "./compare.mjs";
import { activity, keyOf, sha256 } from "./metrics.mjs";

export function retime(report, activeEnds) {
  const since = (value, end) => Number.isFinite(value) && Number.isFinite(end) ? value - end : null;
  const measure = report.measure.map((row) => {
    let lo = 0, hi = activeEnds.length;
    while (lo < hi) {
      const mid = Math.floor((hi + lo) / 2);
      if (activeEnds[mid] / 24 <= row.segmentEndMs) lo = mid + 1;
      else hi = mid;
    }
    const last = activeEnds[lo - 1] / 24;
    const end = Number.isFinite(row.startMs) && Number.isFinite(row.segmentEndMs) && last > row.startMs ? last : null;
    return { ...row, approximatedVoicedEndMs: end,
      voicedEndToFirstHanMs: since(row.firstHanMs, end), voicedEndToReadableMs: since(row.readableMs, end),
      voicedEndToStableMs: since(row.stableMs, end), voicedEndToFinalMs: since(row.finalMs, end),
      cutDelayMs: since(row.segmentEndMs, end) };
  });
  const times = new Map(measure.map((row) => [keyOf(row), row]));
  const client = report.client && { ...report.client, rows: report.client.rows.map((frame) => {
    const row = times.get(frame.key);
    if (!row) throw new Error("Unmatched client revision");
    const painted = (event, delay) => Number.isFinite(delay) && Number.isFinite(event)
      ? since(event + delay, row.approximatedVoicedEndMs) : null;
    return { ...frame, voicedEndToReadableMs: painted(row.readableMs, frame.rendererReadableMs),
      voicedEndToFinalMs: painted(row.finalMs, frame.rendererFinalMs) };
  }) };
  return { ...report, measure, client };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [, , input, output, ...folders] = process.argv;
  if (!output || folders.length < 2) throw new Error("Usage: node thresholds.mjs <pcm> <new.json> <A1> <B1> [<A2> <B2> ...]");
  const pcm = readFileSync(input);
  const reports = folders.map(readReport);
  const audioSha256 = sha256(pcm);
  if (reports.some((r) => r.metrics.audioSha256 !== audioSha256)) throw new Error("Mismatched PCM");
  const pick = (arm) => ({ first: arm.timing.voicedEndToFirstHanMs, stable: arm.timing.voicedEndToStableMs,
    screen: arm.clientTiming.voicedEndToReadableMs ?? null });
  const levels = [0.004, 0.008, 0.016].map((rms) => {
    const ends = activity(pcm, rms);
    const result = compare(reports.map((r) => retime(r, ends)));
    return { rms, before: pick(result.before), after: pick(result.after), pairedDeltaMs: result.pairedDeltaMs };
  });
  writeFileSync(output, JSON.stringify({ audioSha256, levels }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}
