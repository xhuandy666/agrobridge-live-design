// Create a shuffled, version-blind review sheet. Keep the key away from the
// reviewer. Ratings describe the whole meaning, independently of regex checks.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { assignTurns } from "./quality.mjs";
import { sha256 } from "./metrics.mjs";

process.umask(0o077);
const [, , command, directory, referenceFile, ...folders] = process.argv;
const read = (file) => JSON.parse(readFileSync(file));
const save = (name, data) => writeFileSync(path.join(directory, name), JSON.stringify(data, null, 2) + "\n",
  { mode: 0o600, flag: "wx" });
const hash = (value) => sha256(JSON.stringify(value));

if (command === "prepare" && directory && referenceFile && folders.length >= 2) {
  const reference = read(referenceFile);
  const tasks = [];
  const key = {};
  const seed = randomBytes(16).toString("hex");
  for (const [version, folder] of folders.entries()) {
    const { lines } = read(path.join(folder, "captions.json"));
    const { draft } = read(path.join(folder, "workbench.json"));
    const report = read(path.join(folder, "metrics.json"));
    if (report.audioSha256 !== reference.audioSha256) throw new Error("Reference does not match the run");
    const { byCase, outside } = assignTurns(reference.cases, lines);
    const id = hash([seed, version]).slice(0, 10);
    const payload = {
      id,
      turns: reference.cases.map((item, i) => ({
        id: item.id, reference: item.speech, captions: byCase[i].map((l) => l.text),
      })),
      outside: outside.map((l) => l.text),
      draft: draft.split("\n").filter(Boolean),
    };
    tasks.push(payload);
    key[id] = { folder: path.resolve(folder), hash: hash(payload), order: version };
  }
  tasks.sort((a, b) => a.id.localeCompare(b.id));
  const blank = Object.fromEntries(tasks.map((t) => [t.id, { meaning: "", duplicates: [],
    wrongDraftLines: [], notes: {} }]));
  mkdirSync(directory, { mode: 0o700 });
  save("key.json", key);
  save("review.json", tasks);
  save("ratings.json", blank);
} else if (command === "score" && directory) {
  const key = read(path.join(directory, "key.json"));
  const tasks = read(path.join(directory, "review.json"));
  const ratings = read(path.join(directory, "ratings.json"));
  if (new Set(tasks.map((task) => task.id)).size !== Object.keys(key).length) throw new Error("Missing review task");
  const scored = tasks.map((task) => {
    const entry = key[task.id];
    if (hash(task) !== entry.hash) throw new Error("Review content was modified");
    const rating = ratings[task.id];
    const grades = [...rating.meaning.replace(/\s/g, "")];
    if (grades.length !== task.turns.length || grades.some((g) => !"CPXO".includes(g))) {
      throw new Error(task.id + " needs one C, P, X or O per utterance");
    }
    const count = (grade) => grades.filter((g) => g === grade).length;
    const validRows = (numbers, limit) => numbers.every((i) => Number.isInteger(i) && i >= 1 && i <= limit)
      && new Set(numbers).size === numbers.length;
    if (!validRows(rating.wrongDraftLines, task.draft.length) || !validRows(rating.duplicates, task.turns.length)) {
      throw new Error("Review indices must be unique and one-based");
    }
    return {
      ...entry, id: task.id, clear: count("C"), partial: count("P"), incorrect: count("X"), omitted: count("O"),
      duplicates: rating.duplicates.length, draftLines: task.draft.length, wrongDraftLines: rating.wrongDraftLines.length,
    };
  }).sort((a, b) => a.order - b.order);
  save("review-summary.json", scored);
  console.table(scored.map(({ order, clear, partial, incorrect, omitted, duplicates, draftLines, wrongDraftLines }) =>
    ({ order, clear, partial, incorrect, omitted, duplicates, draftLines, wrongDraftLines })));
} else {
  console.error("Usage: node review.mjs prepare <new-directory> <labels.json> <A1> <B1> ... | score <directory>");
  process.exitCode = 1;
}
