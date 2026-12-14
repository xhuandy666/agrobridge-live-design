import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { keyOf, hasChinese, meaningful, percentiles, sha256 } from "./metrics.mjs";

const [, , runner, dist, run, score, output, count = "0"] = process.argv;
if (!output) throw new Error("Usage: node client.mjs <compiled client.swift> <dist> <run> <report-directory> <output.json> [history-size]");
const historySize = Number(count);
if (!Number.isInteger(historySize) || historySize < 0 || historySize > 5000) throw new Error("Use 0–5000 history lines");
const bundle = (extension) => {
  const assets = path.join(dist, "assets");
  const files = readdirSync(assets).filter((file) => file.endsWith(extension));
  if (files.length !== 1) throw new Error("Use a fresh, single-entry production build");
  return readFileSync(path.join(assets, files[0]), "utf8");
};
const js = bundle(".js");
const css = bundle(".css");
const html = '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">'
  + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'">'
  + "<style>" + css + '</style></head><body><div id="root"></div><script type="module">'
  + js.replace(/<\/script/gi, "<\\/script") + "</script></body></html>";
const { measure, lines } = JSON.parse(readFileSync(path.join(score, "captions.json")));
const metrics = JSON.parse(readFileSync(path.join(score, "metrics.json")));
const events = readFileSync(path.join(run, "events.jsonl"), "utf8").trim().split("\n").map((e) => JSON.parse(e));
const eventSha256 = sha256(JSON.stringify(events));
if (metrics.eventSha256 && metrics.eventSha256 !== eventSha256) throw new Error("Events and report differ");
if (!events.length || events[0].type !== "ready" || events.some((event) => !Number.isFinite(event.atMs))) {
  throw new Error("Use a timestamped replay event stream (v2)");
}
const targets = {};
for (const line of lines) {
  if (!hasChinese(line.text)) continue;
  const prefix = [...meaningful(line.text)].slice(0, 4);
  targets[keyOf(line)] = { text: line.text, prefix: prefix.join(""), short: prefix.length < 4 };
}
const probe = "window.replayFixture = " + JSON.stringify({ events, targets, historySize }) + ";\n"
  + readFileSync(new URL("./client-probe.js", import.meta.url), "utf8");
const timeout = events.at(-1).atMs / 1000 + (historySize ? 60 : 15);
const child = spawnSync(path.resolve(runner), {
  input: JSON.stringify({ probe, html, timeout }), timeout: (timeout + 5) * 1000,
  maxBuffer: 32 * 1024 * 1024, encoding: "utf8",
});
if (child.status !== 0) throw new Error(child.stderr || child.stdout || child.error?.message || "WebKit probe failed");
const result = JSON.parse(child.stdout);
const times = new Map(measure.map((m) => [keyOf(m), m]));
const elapsed = (end, start) => Number.isFinite(end) && Number.isFinite(start) ? Math.round(end - start) : null;
const rows = result.rows.map((row) => {
  const engine = times.get(row.key);
  if (!engine) throw new Error("Unexpected client revision");
  return {
    key: row.key, voicedEndToReadableMs: elapsed(row.readableAt, engine.approximatedVoicedEndMs),
    voicedEndToFinalMs: elapsed(row.finalAt, engine.approximatedVoicedEndMs),
    rendererReadableMs: elapsed(row.readableAt, engine.readableMs),
    rendererFinalMs: elapsed(row.finalAt, engine.finalMs),
  };
});
const stats = {};
for (const key of ["voicedEndToReadableMs", "voicedEndToFinalMs", "rendererReadableMs", "rendererFinalMs"]) {
  stats[key] = percentiles(rows.map((row) => row[key]));
}
const summary = {
  historySize,
  userAgent: result.userAgent, reducedMotion: result.reducedMotion, audioSha256: metrics.audioSha256,
  eventSha256, clientSha256: sha256(js + css),
  hiddenFrames: result.hiddenFrames, frameIntervalsMs: percentiles(result.frameIntervals),
  deliveryLagMs: percentiles(result.deliveryLag), peakLineNodes: result.peakNodes,
  total: lines.length, eligible: rows.length, ...stats,
};
writeFileSync(output, JSON.stringify({ summary, rows }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
console.log(JSON.stringify(summary, null, 2));
if (result.hiddenFrames || !stats.rendererReadableMs.sampleCount) process.exitCode = 1;
