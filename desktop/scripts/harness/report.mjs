// Render aggregates only. Caption text, file paths and customer identifiers stay out of the report.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const number = (n, digits = 0) => Number.isFinite(n) ? n.toFixed(digits) : "—";
const pct = (n) => Number.isFinite(n) ? number(100 * n, 1) + "%" : "—";
const times = (p) => p?.sampleCount ? number(p.p50) + " / " + number(p.p95) + " (" + p.sampleCount + ")" : "—";
const fields = (f) => f ? [f.truePositive, f.predictions, f.references].join(" / ") : "—";
const pointLabels = { unit: "单位", term: "术语", code: "型号", quantity: "数量", negation: "否定",
  conditional: "条件", correction: "改口", question: "疑问", meaning: "语义" };

export function renderReport(result) {
  const { before: a, after: b, pairedDeltaMs, mode, durationMs } = result;
  const arms = [a, b];
  const liveFields = mode !== "cloud";
  const text = [
    "# 同一录音的版本对照", "",
    "两版各 " + a.runs + " 轮，单轮 " + number(durationMs / 1000, 2) + " 秒。" +
      (liveFields ? "本地分句并提取询盘。" : "云端分句，只测字幕。") +
      " 录音回放不含系统采音和真实通话。", "",
  ];
  const table = (heading) => text.push("## " + heading, "", "| 指标 | A | B |", "| --- | ---: | ---: |");
  const row = (label, read) => text.push("| " + label + " | " + arms.map(read).join(" | ") + " |");
  table("延迟，毫秒 P50 / P95（有效段数）");
  for (const [key, title] of [
    ["voicedEndToFirstHanMs", "语音结束 → 首个有效汉字"], ["voicedEndToReadableMs", "语音结束 → 引擎可读前缀"],
    ["voicedEndToStableMs", "语音结束 → 引擎文本稳定"], ["voicedEndToFinalMs", "语音结束 → 定稿事件"],
    ["cutDelayMs", "语音结束 → 切段"], ["cutToCommitMs", "切段 → 提交入队"],
    ["writerDelayMs", "入队 → 写入完成"], ["wireToAckMs", "写入完成 → 服务确认"],
    ["commitToRequestMs", "入队 → 翻译请求"], ["requestToFirstHanMs", "请求 → 首个有效汉字"],
    ["sourceToInquiryMs", "英文转写 → 询盘结果"],
  ]) if (arms.some((s) => s.timing[key]?.sampleCount)) row(title, (s) => times(s.timing[key]));
  if (a.clientTiming?.voicedEndToReadableMs) {
    row("语音结束 → WebKit 首次可读", (s) => times(s.clientTiming.voicedEndToReadableMs));
    row("语音结束 → WebKit 全句可读", (s) => times(s.clientTiming.voicedEndToFinalMs));
    row("引擎可读前缀 → WebKit 可读", (s) => times(s.clientTiming.rendererReadableMs));
    if (a.clientCoverage) row("可读帧 / 全句帧 / 可测段", (s) => {
      const c = s.clientCoverage;
      return [c.observed, c.observedFinal, c.eligible].join(" / ");
    });
  }
  row("各轮网络往返 P50 / P95", (s) => s.networkRttPerRun.map(times).join("，"));
  text.push("", "引擎按 20 毫秒窗估计语音结束。WebKit 按原速投递，要求连续两帧可见。未测或缺失的值显示为 —。", "",
    "## 逐句配对", "", "| B 减 A | 毫秒 P50 / P95（配对数） | 更快 / 更慢 | 仅 A 可测 / 仅 B 可测 |",
    "| --- | ---: | ---: | ---: |");
  for (const [key, label] of [["firstHanMs", "首字"], ["stableMs", "稳定"],
    ["clientReadableMs", "WebKit 首次可读"], ["clientFinalMs", "WebKit 全句可读"]]) {
    const d = pairedDeltaMs[key];
    if (d) text.push("| " + label + " | " + times(d) + " | " + number(d.faster) + " / " + number(d.slower)
      + " | " + number(d.beforeOnly) + " / " + number(d.afterOnly) + " |");
  }
  text.push("", "配对只包含双方可测的同一句或同一采样范围。负值表示 B 更快。分句变化、缺失和网络变化会影响对照。", "");
  table("完整性与质量");
  row("定稿 / 无有效中文 / 明确缺口", (s) => [s.finalCaptions, s.missingChinese, s.gaps].join(" / "));
  row("重复定稿 / 未解释的缺段 / 恢复连接", (s) => [s.duplicateFinals, number(s.missingSegments), s.reconnects].join(" / "));
  if (liveFields) {
    row("英文不可用 / 提取失败 / 过载 / 未回传", (s) =>
      [s.missingSource, s.unavailableExtractions, s.overloaded, s.noOutcome].map((n) => number(n)).join(" / "));
    row("待确认 / 工作台字段", (s) => number(s.pendingFields) + " / " + number(s.workbenchFields));
    row("缺少证据或位置不符", (s) => s.evidenceErrors);
  }
  if (a.quality) {
    row("整句无内容 / 标注总句数", (s) => s.quality.noContent + " / " + s.quality.turns);
    row("拆分句 / 跨句合并段 / 疑似重复", (s) =>
      [s.quality.splitTurns, s.quality.mergedSegments, s.quality.repeatedCandidates].join(" / "));
    row("检查点命中 / 总数", (s) => s.quality.hit + " / " + s.quality.total);
    for (const [key, label] of Object.entries(pointLabels)) {
      if (a.quality.categories[key]) row(label, (s) => {
        const p = s.quality.categories[key];
        return p.hit + " / " + p.total;
      });
    }
    if (liveFields) {
      row("询盘字段正确 / 提取 / 参考", (s) => fields(s.quality.fields));
      row("字段精确率 / 召回率 / F1", (s) => {
        const f = s.quality.fields;
        return [pct(f.precision), pct(f.recall), number(f.f1, 3)].join(" / ");
      });
      row("草稿禁写规则命中 / 草稿行数", (s) => s.quality.forbiddenDraftHits + " / " + s.quality.draftLines);
    }
    text.push("", "检查点、疑似重复和禁写规则需要按原文复核。待确认候选可命中字段，不能据此推断整句准确率或草稿可直接发送。", "");
  } else text.push("", "缺少逐句标注，无法计算译文准确率。", "");
  table("每轮平均用量和资源");
  row("翻译 / 转写任务 / 字段提取请求", (s) =>
    [s.meanCalls.realtime, s.meanCalls.transcription, s.meanCalls.inquiry].map((n) => number(n, 1)).join(" / "));
  for (const key of liveFields ? ["meanRealtimeTokens", "meanFieldTokens"] : ["meanRealtimeTokens"]) {
    row((key === "meanRealtimeTokens" ? "实时" : "提取") + " Token 输入 / 其中缓存 / 输出", (s) =>
      ["input", "cached", "output"].map((k) => number(s[key][k], 1)).join(" / "));
  }
  if (liveFields) row("转写计费秒数", (s) => number(s.meanTranscriptionSeconds, 1));
  row("用量齐全的轮次 / 总轮次", (s) => s.meteredRuns + " / " + s.runs);
  row("估算美元 / 轮", (s) => s.meanUsd == null ? "不全，已观测 " + number(s.observedMeanUsd, 5) : number(s.meanUsd, 5));
  row("估算美元 / 分钟", (s) => number(s.usdPerMinute, 5));
  row("单核 CPU 用量（%）", (s) => number(s.meanCpuPct, 2));
  row("峰值 RSS（MiB）", (s) => number(s.meanPeakRssMiB, 1));
  text.push("", "资源仅统计回放进程。估算费用来自实际返回用量和固定单价。回执不全时不估每分钟费用。", "");
  return text.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [, , source, output] = process.argv;
  if (!output) throw new Error("Usage: node report.mjs <comparison.json> <new-report.md>");
  writeFileSync(output, renderReport(JSON.parse(readFileSync(source))), { flag: "wx", mode: 0o600 });
}
