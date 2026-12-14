// Compare the desktop's own IPC diagnostics with the corresponding audio clock.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { keyOf, percentiles } from "./metrics.mjs";

const [, , directory, diagnosticFile, output] = process.argv;
if (!output) throw new Error("Usage: node native-metrics.mjs <report-folder> <diagnostics.json> <output.json>");
const { measure } = JSON.parse(readFileSync(path.join(directory, "captions.json")));
const diagnostic = JSON.parse(readFileSync(diagnosticFile));
const ready = diagnostic.filter((event) => event.type === "ready");
if (ready.length !== 1) throw new Error("Supply a single uninterrupted diagnostic replay");
const offset = ready[0].webviewMs - ready[0].atMs;
const byRevision = new Map();
for (const event of diagnostic) {
  if (event.sequence == null) continue;
  const key = keyOf(event);
  if (!byRevision.has(key)) byRevision.set(key, {});
  byRevision.get(key)[event.type] = event;
}
const elapsed = (end, start) => Number.isFinite(end) && Number.isFinite(start) ? end - start : null;
const rows = measure.map((line) => {
  const received = byRevision.get(keyOf(line));
  if (!received?.final || received.final.atMs !== line.finalMs) throw new Error("Diagnostic and replay events differ");
  const voiced = line.approximatedVoicedEndMs == null ? null : line.approximatedVoicedEndMs + offset;
  return {
    key: keyOf(line),
    firstToPaintMs: elapsed(received.paintOpportunity?.webviewMs, received.delta?.webviewMs),
    voicedEndToPaintMs: elapsed(received.paintOpportunity?.webviewMs, voiced),
    voicedEndToReadableMs: elapsed(received.readableOpportunity?.webviewMs, voiced),
    voicedEndToFinalFrameMs: elapsed(received.finalOpportunity?.webviewMs, voiced),
    finalToFrameMs: elapsed(received.finalOpportunity?.webviewMs, received.final.webviewMs),
  };
});
const summary = { total: rows.length };
for (const key of Object.keys(rows[0] ?? {})) {
  if (key !== "key") summary[key] = percentiles(rows.map((row) => row[key]));
}
writeFileSync(output, JSON.stringify({ summary, rows }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
console.log(JSON.stringify(summary));
