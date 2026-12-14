import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { meaningful, percentiles, sha256 } from "./metrics.mjs";

const match = (text, expression) => new RegExp(expression, "iu").test(text.normalize("NFKC"));

function matchesField(f, target) {
  if (target.kind !== f.kind) return false;
  if (target.scope === "negative" && f.polarity !== "negative") return false;
  if (["question", "conditional", "correction"].includes(target.scope) && !f[target.scope]) return false;
  if (target.scope === "affirmative" && f.polarity !== "affirmative") return false;
  if (target.product && !match(f.product, target.product)) return false;
  if (target.unit && !match(f.unit, f.kind === "price" ? target.unit : "^(?:" + target.unit + ")$")) return false;
  const numeric = ["quantity", "price", "concentration"].includes(f.kind);
  const pattern = numeric ? "^(?:" + target.value + ")$" : target.value;
  return match(f.value, pattern);
}

// One label cannot validate two predictions. Reassign a match when
// another candidate can cover it (maximum bipartite matching).
function pairFields(fields, targets) {
  const owners = new Map();
  function assign(fieldIndex, seen) {
    for (const [targetIndex, target] of targets.entries()) {
      if (seen.has(targetIndex) || !matchesField(fields[fieldIndex], target)) continue;
      seen.add(targetIndex);
      const other = owners.get(targetIndex);
      if (other === undefined || assign(other, seen)) {
        owners.set(targetIndex, fieldIndex);
        return true;
      }
    }
    return false;
  }
  fields.forEach((_, index) => assign(index, new Set()));
  return owners;
}

function ratio(numerator, denominator) {
  return denominator === 0 ? null : numerator / denominator;
}

export function fieldScores(truePositive, predictions, references) {
  return { truePositive, predictions, references,
    falsePositive: predictions - truePositive, falseNegative: references - truePositive,
    precision: ratio(truePositive, predictions), recall: ratio(truePositive, references),
    f1: ratio(2 * truePositive, predictions + references) };
}

export function assignTurns(cases, lines) {
  const byCase = cases.map(() => []);
  const outside = [];
  const merged = [];
  for (const line of lines) {
    const hits = [];
    for (const [index, item] of cases.entries()) {
      const amount = Math.min(item.endSample, line.endSample) - Math.max(item.startSample, line.startSample);
      if (amount > 0) hits.push({ index, amount });
    }
    hits.sort((a, b) => b.amount - a.amount);
    if (hits.length > 1) merged.push(line.sequence);
    if (hits.length) byCase[hits[0].index].push(line);
    else outside.push(line);
  }
  return { byCase, outside, merged };
}

export function score(reference, captions, workbench) {
  const { cases } = reference;
  const { lines, measure } = captions;
  const times = new Map(measure.map((m) => [m.sequence, m]));
  const { byCase, outside, merged } = assignTurns(cases, lines);
  const seen = new Set();
  let previous = 0;
  let expected = 0;
  let tp = 0;
  const categories = {};
  const fieldCounts = {};
  const add = (kind, key) => {
    const counts = fieldCounts[kind] ??= { truePositive: 0, predictions: 0, references: 0 };
    counts[key]++;
  };
  for (const row of lines) for (const field of row.fields) add(field.kind, "predictions");
  const rows = [];
  for (const [index, item] of cases.entries()) {
    if (!item.id || seen.has(item.id) || !Number.isInteger(item.startSample) || !Number.isInteger(item.endSample)
        || item.startSample < previous || item.endSample <= item.startSample || !item.checks?.length) {
      throw new Error("Missing, duplicated or overlapping labelled utterance");
    }
    seen.add(item.id);
    previous = item.endSample;
    const related = byCase[index];
    const fields = related.flatMap((line) => line.fields);
    const text = related.map((line) => line.text).join(" ");
    const usable = related.filter((line) => meaningful(line.text));
    const missed = [];
    for (const [category, pattern] of item.checks) {
      const count = categories[category] ??= { hit: 0, total: 0 };
      count.total++;
      if (match(text, pattern)) count.hit++;
      else missed.push(category);
    }
    const matches = pairFields(fields, item.fields);
    for (const field of item.fields) add(field.kind, "references");
    for (const index of matches.keys()) add(item.fields[index].kind, "truePositive");
    expected += item.fields.length;
    tp += matches.size;
    const correct = new Set(matches.values());
    const claimed = (item.forbiddenDraft ?? []).filter((pattern) => match(workbench.draft, pattern));
    const first = times.get(usable[0]?.sequence);
    const last = times.get(usable.at(-1)?.sequence);
    const end = item.endSample / 24;
    const single = related.length === 1 && !merged.includes(related[0].sequence);
    const latency = (value) => single && Number.isFinite(value) ? value - end : null;
    const hints = related.map((line) => line.identifierHint).filter(Boolean);
    const identifier = item.referenceCode ? {
      correct: !missed.includes("code"),
      hintCorrect: hints.includes(item.referenceCode),
      hintWrong: hints.some((value) => value !== item.referenceCode),
      anyHint: hints.length > 0,
    } : null;
    rows.push({
      id: item.id, sequences: related.map((line) => line.sequence), missed, identifier,
      noContent: !usable.length, split: related.length > 1, merged: related.some((line) => merged.includes(line.sequence)),
      firstHanMs: latency(first?.firstHanMs), readableMs: latency(first?.readableMs), stableMs: latency(last?.stableMs),
      missedFields: item.fields.filter((_, j) => !matches.has(j)),
      unmatchedFields: fields.filter((_, j) => !correct.has(j)), forbiddenDraftHits: claimed,
    });
  }
  const counts = Object.values(categories);
  const predictions = lines.reduce((n, line) => n + line.fields.length, 0);
  const total = counts.reduce((n, c) => n + c.total, 0);
  const hit = counts.reduce((n, c) => n + c.hit, 0);
  const repeated = lines.filter((line, i) => i > 0 && meaningful(line.text).length >= 4
    && meaningful(line.text) === meaningful(lines[i - 1].text));
  const claimLines = workbench.draft.split("\n").filter(Boolean);
  const ids = rows.map((r) => r.identifier).filter(Boolean);
  const summary = {
    turns: rows.length, noContent: rows.filter((r) => r.noContent).length,
    splitTurns: rows.filter((r) => r.split).length, mergedSegments: merged.length,
    extraSegments: outside.length, repeatedCandidates: repeated.length,
    checkedPoints: { hit, total, accuracy: ratio(hit, total) },
    allChecksPassed: rows.filter((r) => !r.missed.length).length, categories,
    fields: fieldScores(tp, predictions, expected),
    fieldsByKind: Object.fromEntries(Object.entries(fieldCounts).map(([kind, counts]) =>
      [kind, fieldScores(counts.truePositive, counts.predictions, counts.references)])),
    identifiers: ids.length ? {
      total: ids.length, correct: ids.filter((id) => id.correct).length,
      correctedReadingAvailable: ids.filter((id) => !id.correct && id.hintCorrect).length,
      unhelpfulHints: ids.filter((id) => id.hintWrong).length,
      alertsOnCorrect: ids.filter((id) => id.correct && id.anyHint).length,
    } : null,
    draftLines: claimLines.length,
    draftSpecificLines: claimLines.filter((s) => /“|Please confirm| for (?!which)/u.test(s)).length,
    forbiddenDraftHits: rows.reduce((n, row) => n + row.forbiddenDraftHits.length, 0),
    firstHanMs: percentiles(rows.map((r) => r.firstHanMs)),
    readableMs: percentiles(rows.map((r) => r.readableMs)), stableMs: percentiles(rows.map((r) => r.stableMs)),
  };
  return { summary, rows, extraSequences: outside.map((e) => e.sequence), repeatedSequences: repeated.map((e) => e.sequence) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [, , directory, referencePath] = process.argv;
  if (!directory || !referencePath) throw new Error("Usage: node quality.mjs <report-directory> <reference.json>");
  const read = (name) => JSON.parse(readFileSync(path.join(directory, name + ".json")));
  const source = readFileSync(referencePath);
  const reference = JSON.parse(source);
  const metrics = read("metrics");
  if (!reference.audioSha256 || metrics.audioSha256 !== reference.audioSha256 || reference.sampleRate !== 24000) {
    throw new Error("Reference must match the replay audio");
  }
  const report = score(reference, read("captions"), read("workbench"));
  report.referenceSha256 = sha256(source);
  writeFileSync(path.join(directory, "quality.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify(report.summary, null, 2));
}
