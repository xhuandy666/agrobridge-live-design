import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { analyze, metrics, sha256 } from "./harness/metrics.mjs";

process.umask(0o077);
const [directory, pcmPath, output = directory, implementation] = process.argv.slice(2);
if (!directory || !pcmPath) {
  console.error("Usage: node scripts/replay-metrics.mjs <run> <pcm> [new-report-directory] [src/inquiry.ts]");
  process.exit(1);
}
const workbench = implementation ? pathToFileURL(path.resolve(implementation)) : new URL("../src/inquiry.ts", import.meta.url);
const { assembleInquiry, draftConfirmation, subtitleReview, enrichLine } = await import(workbench);
const read = (file) => fs.readFileSync(path.join(directory, file), "utf8");
const run = JSON.parse(read("run.json"));
const resource = fs.existsSync(path.join(directory, "resource.json")) ? JSON.parse(read("resource.json")) : null;
const pcm = fs.readFileSync(pcmPath);
const digest = sha256(pcm);
if (!pcm.length || pcm.length % 2 !== 0 || Math.floor(pcm.length / 48) !== run.durationMs
    || (run.audioSha256 && run.audioSha256 !== digest) || (resource && resource.audioSha256 !== digest)) {
  throw new Error("The PCM differs from the recording used for this replay");
}
const events = read("events.jsonl").trim().split("\n").filter(Boolean).map((row) => JSON.parse(row));
const analysis = analyze(events, pcm);
const { gaps, measure } = analysis;
const review = new URL("./review.ts", workbench);
const { identifierHint } = fs.existsSync(review) ? await import(review) : {};
const lines = analysis.lines.map((line) => {
  const enriched = enrichLine ? enrichLine(line, { revision: line.revision }) : line;
  return { ...enriched, identifierHint: identifierHint?.(enriched) ?? null };
});
const entries = assembleInquiry(lines, new Set());
const draft = draftConfirmation(entries, lines);
const summary = {
  ...metrics(events, analysis, run), resource, audioSha256: digest,
  eventSha256: sha256(JSON.stringify(events)),
  workbenchHash: sha256(Buffer.concat([fs.readFileSync(workbench), fs.existsSync(review) ? fs.readFileSync(review) : Buffer.alloc(0)])),
  reviewFlags: lines.reduce((counts, line) => {
    const reason = subtitleReview(line);
    if (reason) counts[reason] = (counts[reason] ?? 0) + 1;
    return counts;
  }, {}),
  workbenchFields: entries.length, pendingFields: entries.filter((entry) => entry.status === "待确认").length,
};
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
const reports = { "metrics.json": summary, "captions.json": { lines, gaps, measure }, "workbench.json": { entries, draft } };
for (const name of Object.keys(reports)) {
  if (fs.existsSync(path.join(output, name))) throw new Error("Choose a new output directory to preserve existing measurements");
}
for (const [name, data] of Object.entries(reports)) {
  fs.writeFileSync(path.join(output, name), JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
}
console.log(JSON.stringify(summary, null, 2));
if (summary.evidenceMismatches || (run.schemaVersion >= 2 && summary.missingEvidence)
    || summary.status !== "completed" || summary.anomalies.duplicateFinals) process.exitCode = 1;
