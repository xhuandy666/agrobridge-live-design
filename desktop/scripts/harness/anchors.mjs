// Spot checks for recordings without a verified full transcript. Each source
// interval may match several captions; no dependence on segment numbering.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sha256 } from "./metrics.mjs";

const [, , folder, spec] = process.argv;
if (!spec) throw new Error("Usage: node anchors.mjs <score-folder> <reference.json>");
const data = readFileSync(spec);
const reference = JSON.parse(data);
const metrics = JSON.parse(readFileSync(path.join(folder, "metrics.json")));
if (!reference.audioSha256 || metrics.audioSha256 !== reference.audioSha256 || reference.sampleRate !== 24000) {
  throw new Error("Spot checks must be bound to the replayed PCM");
}
const { lines } = JSON.parse(readFileSync(path.join(folder, "captions.json")));
const checks = {};
for (const section of ["anchors", "uncertain", "risks"]) {
  const rows = (reference[section] ?? []).map(([start, end, kind, expression], i) => {
    if (!(0 <= start && start < end && end <= metrics.durationMs / 1000 + 0.001)) {
      throw new Error("Invalid reference time window");
    }
    const clips = lines.filter((line) => Math.min(line.endSample / 24000, end)
      - Math.max(line.startSample / 24000, start) > Math.min(0.25, (end - start) / 2));
    const text = clips.map((line) => line.text).join(" ").normalize("NFKC");
    return { id: i + 1, kind, start, end, hit: new RegExp(expression, "iu").test(text),
      sequences: clips.map((line) => line.sequence) };
  });
  checks[section] = { total: rows.length, hit: rows.filter((row) => row.hit).length, rows };
}
writeFileSync(path.join(folder, "anchors.json"), JSON.stringify({ referenceSha256: sha256(data), checks }, null, 2)
  + "\n", { flag: "wx", mode: 0o600 });
for (const [kind, result] of Object.entries(checks)) console.log(kind, result.hit, "/", result.total);
