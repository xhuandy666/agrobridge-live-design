import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import { demo, desktop, type Anchor, type CallSignal, type Device, type Settings, type TranslationEvent } from "./desktop";
import { assembleInquiry, copyableLine, enrichLine, subtitleReview, type Accent, type Call, type Line, type LineEvidence } from "./inquiry";
import { emptyTimeline, finishTimeline, receiveCaption, receiveEvidence } from "./timeline";
import { meaningful, hasChinese } from "./legibility";
import { Caption } from "./caption";
import { Banner, Icon, Popover, Segmented, Sheet, Slider, StatusPill, Switch, Wave, useFlash } from "./ui";
import { SettingsSheet, type Display } from "./preferences";
import { Workbench, clock } from "./workbench";
import "./style.css";

type Phase = "idle" | "connecting" | "ready" | "stopping" | "paused" | "error";
type Form = "capsule" | "live" | "stage" | "workbench";
type PopoverName = "status" | "menu" | "source";
type Diagnostic = { type: string; [field: string]: number | string | boolean | null };

const phaseText: Record<Phase, string> = {
  idle: "待机", connecting: "连接中", ready: "已就绪", stopping: "正在结束", paused: "已暂停", error: "会话中断",
};
const accentLabels: Record<Accent, string> = { general: "通用口音", pakistan: "巴基斯坦", middleEast: "中东" };
const accents = [
  { value: "general", label: "通用" },
  { value: "pakistan", label: "巴基斯坦" },
  { value: "middleEast", label: "中东" },
] as const;
const segmentation = [
  { value: "local", label: "本地 · 双语询盘" },
  { value: "cloud", label: "云端 · 中文字幕" },
] as const;
const sizes = [
  { value: "small", label: "小" },
  { value: "normal", label: "标准" },
  { value: "large", label: "大" },
] as const;
const baseLine = { revision: 1, startSample: null, endSample: null, english: "", fields: [], gap: false };
const zeroUsage = { input: 0, output: 0, cached: 0, audioInput: 0, textInput: 0,
  cachedAudio: 0, cachedText: 0, audioOutput: 0, textOutput: 0 };
const usageKeys = Object.keys(zeroUsage) as (keyof typeof zeroUsage)[];

const params = new URLSearchParams(location.search);
const shot = demo && params.has("shot");
const still = demo && (shot || params.has("still"));
const demoForm = (["capsule", "live", "stage", "workbench"] as const)
  .find((value) => value === params.get("form")) ?? null;

function loadDisplay(): Display {
  const fallback: Display = { theme: "dark", textSize: "normal", english: true, opacity: 98 };
  try {
    const stored = JSON.parse(localStorage.getItem("agrobridge.display") ?? "null");
    if (!stored || typeof stored !== "object") return fallback;
    return {
      theme: ["auto", "light", "dark"].includes(stored.theme) ? stored.theme : fallback.theme,
      textSize: ["small", "normal", "large"].includes(stored.textSize) ? stored.textSize : fallback.textSize,
      english: typeof stored.english === "boolean" ? stored.english : fallback.english,
      opacity: Number.isFinite(stored.opacity) ? Math.min(98, Math.max(40, stored.opacity)) : fallback.opacity,
    };
  } catch {
    return fallback;
  }
}

const initialDisplay: Display = {
  ...loadDisplay(),
  ...(demo && params.get("theme") ? { theme: params.get("theme") as Display["theme"] } : {}),
  ...(demo && params.get("size") ? { textSize: params.get("size") as Display["textSize"] } : {}),
};

// This marks a rendering opportunity on a visible view. The independent
// WebKit harness additionally checks opacity, clipping and the final prefix.
function usePaintTiming(stage: string, run: number | null, line: Line | undefined, report: (event: Diagnostic) => void) {
  const sequence = line?.sequence;
  const revision = line?.revision;
  const last = useRef("");
  useLayoutEffect(() => {
    if (run === null || sequence === undefined || revision === undefined || document.hidden) return;
    const id = [run, sequence, revision].join("/");
    if (last.current === id) return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame((now) => {
        if (document.hidden) return;
        last.current = id;
        report({ type: stage, sequence, revision, webviewMs: Math.round(now) });
      });
    });
    return () => { cancelAnimationFrame(first); cancelAnimationFrame(second); };
  }, [stage, run, sequence, revision, report]);
}

function App() {
  const [settings, setSettings] = useState<Settings>();
  const [devices, setDevices] = useState<Device[]>([]);
  const [deviceId, setDeviceId] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [sourceRecovery, setSourceRecovery] = useState(false);
  const [waiting, setWaiting] = useState("");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [dismissed, setDismissed] = useState("");
  const [{ lines, partial }, setTimeline] = useState(emptyTimeline);
  const [checked, setChecked] = useState(new Set<string>());
  const [shown, showLine] = useState<number | null>(null);
  const [level, setLevel] = useState(0);
  const [pending, setPending] = useState(0);
  const [sentSamples, setSentSamples] = useState(0);
  const [latency, setLatency] = useState<number | null>(null);
  const [vocabulary, setVocabulary] = useState<{ version: string; entries: number } | null>(null);
  const [accent, setAccent] = useState<Accent>("general");
  const [customer, setCustomer] = useState("");
  const [cloudVad, setCloudVad] = useState(false);
  const [autoWake, setAutoWake] = useState(false);
  const [callHint, setCallHint] = useState<CallSignal>("none");
  const [display, setDisplay] = useState<Display>(initialDisplay);
  const [pass, setPass] = useState(false);
  const [form, setForm] = useState<Form>(demoForm ?? "stage");
  const [popover, setPopover] = useState<{ name: PopoverName; anchor: HTMLElement } | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [stripOpen, setStripOpen] = useState(false);
  const [openedWorkbench, setOpenedWorkbench] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [saved, setSaved] = useState(false);
  const [metadata, setMetadata] = useState<Omit<Call, "lines" | "inquiry"> | null>(null);
  const [frame, setFrame] = useState({ width: 780, height: 520 });
  const [captionH, setCaptionH] = useState(0);
  const [extraH, setExtraH] = useState(0);
  const [sheetNeed, setSheetNeed] = useState(0);
  const [copied, flashCopied] = useFlash();

  const run = useRef<number | null>(null);
  const counter = useRef(0);
  const eventLog = useRef<Diagnostic[]>([]);
  const usageTotals = useRef({ ...zeroUsage });
  const usageReports = useRef(0);
  const pendingAction = useRef<(action: string) => void>(() => {});
  const maxSequence = useRef(0);
  const maxSample = useRef(0);
  const initialPhase = useRef<Phase>("idle");
  const requestedAt = useRef(new Map<number, number>());
  const lastForm = useRef<Form>(form);
  const lastFrame = useRef<{ width: number; height: number } | null>(null);
  const bootstrapped = useRef(false);
  const captionInner = useRef<HTMLDivElement>(null);
  const extraRef = useRef<HTMLDivElement>(null);

  const active = phase === "ready" || phase === "connecting" || phase === "stopping";
  const locked = active || phase === "paused";
  const selectedIndex = shown === null ? lines.length - (partial ? 0 : 1) : lines.findIndex((line) => line.sequence === shown);
  const visible = shown === null && partial ? partial : lines[selectedIndex];
  const previous = selectedIndex > 0 ? lines[selectedIndex - 1] : undefined;
  const displayed = shown === null && form === "live" && visible && !visible.gap && hasChinese(visible.text)
    ? visible : undefined;
  const needEntries = form === "workbench" || Boolean(metadata?.endedAt);
  const entries = useMemo(() => needEntries ? assembleInquiry(lines, checked) : [], [lines, checked, needEntries]);
  const record = useMemo(() => metadata?.endedAt && lines.some((line) => line.finalText)
    ? { ...metadata, lines: lines.filter((line) => line.finalText)
      .map((line) => ({ ...line, captionReview: subtitleReview(line) || undefined })), inquiry: entries }
    : null, [metadata, lines, entries]);
  const canStart = Boolean(settings?.hasKey && deviceId && !refreshing);
  const stateText = sourceRecovery ? "正在重新识别音源" : waiting || phaseText[phase];
  const tone = sourceRecovery || waiting ? "connecting" : phase;
  const device = devices.find(({ id }) => id === deviceId);
  const deviceLabel = device
    ? `${device.id === "whatsapp" ? "" : "系统声音 · "}${device.name}`
    : "未检测到音源";

  const log = useCallback((value: Diagnostic) => {
    eventLog.current.push({ webviewMs: Math.round(performance.now()), ...value });
    // Keep the opening samples for comparison with long-call tail latency.
    if (eventLog.current.length > 32_000) eventLog.current.splice(256, 512);
  }, []);

  const copy = useCallback(async (text: string, quiet = false) => {
    try {
      await desktop.copy(text);
      if (quiet) flashCopied();
      else setStatus("已复制。");
    } catch (reason) {
      setError(String(reason));
    }
  }, [flashCopied]);

  const report = useCallback((message: string) => {
    if (message === "纪要已加密保存。") setSaved(true);
    if (message === "历史纪要已清除。") setSaved(false);
    setStatus(message);
  }, []);

  const copyDiagnostics = useCallback(() => {
    const summary = { type: "summary", beganAt: metadata?.beganAt, endedAt: metadata?.endedAt,
      sentSamples, usageReports: usageReports.current, ...usageTotals.current };
    void copy(JSON.stringify([...eventLog.current, summary], null, 2));
  }, [metadata, sentSamples, copy]);

  const goForm = useCallback((next: Form) => {
    setForm(next);
    setPopover(null);
    setStripOpen(false);
  }, []);

  const closeWorkbench = useCallback(() => goForm(locked ? "live" : "stage"), [goForm, locked]);
  const copyFromWorkbench = useCallback((text: string) => copy(text, true), [copy]);

  const openPopover = (name: PopoverName, anchor: HTMLElement) =>
    setPopover((prior) => (prior?.name === name && prior.anchor === anchor ? null : { name, anchor }));

  const patchDisplay = useCallback((patch: Partial<Display>) => setDisplay((prior) => ({ ...prior, ...patch })), []);

  const check = useCallback((id: string) => {
    setSaved(false);
    setChecked((prior) => {
      const next = new Set(prior);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const onSheetNatural = useCallback((height: number) => {
    const next = Math.min(height + 28, 520);
    setSheetNeed((prior) => (prior === next ? prior : next));
  }, []);

  useEffect(() => {
    let mounted = true;
    desktop.settings().then((loaded) => {
      if (!mounted) return;
      setSettings(loaded);
      setSheetOpen(loaded.supported && !loaded.hasKey);
      if (loaded.supported) void refresh();
    }).catch((reason) => setError(String(reason)));
    const cleanup = desktop.actions((action) => pendingAction.current(action));
    return () => { mounted = false; void cleanup.then((unlisten) => unlisten()).catch(() => {}); };
  }, []);

  useEffect(() => {
    if (!autoWake || locked || deviceId !== "whatsapp") {
      setCallHint("none");
      return;
    }
    let watching = true;
    let consecutive = 0;
    let previousSignal: CallSignal = "none";
    let request = false;
    const task = window.setInterval(async () => {
      if (request) return;
      request = true;
      try {
        const detected = await desktop.activeSource();
        if (watching) {
          consecutive = detected === "none" ? 0 : detected === previousSignal ? consecutive + 1 : 1;
          previousSignal = detected;
          setCallHint(consecutive >= 2 ? detected : "none");
          if (consecutive === 2) {
            goForm("stage");
            desktop.wake().catch((reason) => setError(String(reason)));
          }
        }
      } catch { if (watching) setCallHint("none"); }
      finally { request = false; }
    }, 750);
    return () => { watching = false; window.clearInterval(task); };
  }, [autoWake, locked, deviceId, goForm]);

  useEffect(() => {
    const update = window.setTimeout(() => {
      desktop.opacity(display.opacity).catch((reason) => setError(String(reason)));
    }, 80);
    return () => window.clearTimeout(update);
  }, [display.opacity]);

  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: light)");
    const apply = () => {
      document.documentElement.dataset.theme = display.theme === "auto"
        ? (media.matches ? "light" : "dark") : display.theme;
    };
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [display.theme]);

  useEffect(() => {
    try {
      localStorage.setItem("agrobridge.display", JSON.stringify(display));
    } catch {
      // 隐私模式下无法持久化，忽略即可
    }
  }, [display]);

  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(""), 4000);
    return () => window.clearTimeout(timer);
  }, [status]);

  useEffect(() => {
    if (!sheetOpen) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSheetOpen(false);
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [sheetOpen]);

  useEffect(() => {
    if (form === "workbench") setOpenedWorkbench(true);
  }, [form]);

  useEffect(() => {
    const inner = captionInner.current;
    const extra = extraRef.current;
    const observer = new ResizeObserver(() => {
      setCaptionH(inner?.offsetHeight ?? 0);
      setExtraH(extra?.offsetHeight ?? 0);
    });
    if (inner) observer.observe(inner);
    if (extra) observer.observe(extra);
    return () => observer.disconnect();
  }, []);

  const readable = displayed && (displayed.finalText || [...meaningful(displayed.text)].length >= 4);
  usePaintTiming("paintOpportunity", run.current, displayed, log);
  usePaintTiming("readableOpportunity", run.current, readable ? displayed : undefined, log);
  usePaintTiming("finalOpportunity", run.current, displayed?.finalText ? displayed : undefined, log);

  const banner = error
    ? { key: `error:${error}`, tone: "error" as const, text: error, dismiss: true,
        action: phase === "error" ? { label: "重新开始", run: () => void start() } : undefined }
    : callHint !== "none"
      ? { key: `hint:${callHint}`, tone: "hint" as const, dismiss: true,
          text: callHint === "incoming" ? "检测到 WhatsApp 来电，接通后可开始翻译。" : "检测到 WhatsApp 通话，可以开始翻译。",
          action: callHint === "connected" && canStart ? { label: "开始翻译", run: () => void start() } : undefined }
      : settings && !settings.supported
        ? { key: "unsupported", tone: "info" as const, text: "请在 Windows 或 macOS 桌面应用中使用实时采音。", dismiss: false }
        : status
          ? { key: `status:${status}`, tone: "info" as const, text: status, dismiss: true }
          : null;
  const bannerOn = Boolean(banner && banner.key !== dismissed);
  const strip = stripOpen && !bannerOn;
  const pad = extraH > 0 ? extraH + 6 : 0;
  const popH = strip ? 36 : 0;
  const stageCaption = Math.max(104, captionH);

  useLayoutEffect(() => {
    const caption = captionInner.current?.offsetHeight ?? 0;
    const extra = extraRef.current?.offsetHeight ?? 0;
    const inset = extra > 0 ? extra + 6 : 0;
    const base = form === "capsule" ? 56
      : form === "live" ? Math.min(460, Math.max(198, 112 + caption + inset + (strip ? 36 : 0)))
      : form === "stage" ? Math.max(520, 388 + Math.max(104, caption) + inset)
      : 800 + inset;
    const height = sheetOpen ? Math.max(base, sheetNeed) : base;
    const width = form === "workbench" ? 1080 : form === "capsule" ? 400 : 780;
    setFrame((prior) => (prior.width === width && prior.height === height ? prior : { width, height }));
  });

  useEffect(() => {
    if (demo) return;
    const previous = lastForm.current;
    lastForm.current = form;
    const anchor: Anchor = form === "workbench" ? "center"
      : form === "capsule" || previous === "capsule" ? "topRight" : "bottom";
    const apply = () => {
      lastFrame.current = frame;
      desktop.frame(frame.width, frame.height, anchor).catch((reason) => setError(String(reason)));
    };
    if (lastFrame.current && frame.height < lastFrame.current.height) {
      const timer = window.setTimeout(apply, 320);
      return () => window.clearTimeout(timer);
    }
    apply();
  }, [frame, form]);

  useEffect(() => {
    if (!demo || bootstrapped.current || !settings?.hasKey || !deviceId) return;
    bootstrapped.current = true;
    const names = ["status", "menu", "source"] as const;
    const wanted = names.find((name) => name === params.get("pop"));
    const present = () => {
      const anchor = wanted ? document.querySelector<HTMLElement>(`[data-pop="${wanted}"]`) : null;
      if (wanted && anchor) setPopover({ name: wanted, anchor });
      if (params.has("sheet")) setSheetOpen(true);
      if (params.has("strip")) setStripOpen(true);
    };
    if (!shot) {
      present();
      return;
    }
    void (async () => {
      await start();
      setForm(demoForm ?? "live");
      present();
    })();
  });

  async function refresh() {
    setRefreshing(true);
    setError("");
    try {
      const available = await desktop.devices();
      setDevices(available);
      setDeviceId((prior) => available.some(({ id }) => id === prior)
        ? prior : available.find(({ isDefault }) => isDefault)?.id ?? available[0]?.id ?? "");
      if (!available.length) setError("未找到活动音源。接好耳机或扬声器后刷新。");
    } catch (reason) { setError(String(reason)); }
    finally { setRefreshing(false); }
  }

  function updateLine(line: Line) {
    maxSequence.current = Math.max(maxSequence.current, line.sequence);
    maxSample.current = Math.max(maxSample.current, line.endSample ?? 0);
    setTimeline((prior) => receiveCaption(prior, line));
  }

  function finish(next: Phase) {
    run.current = null;
    setPhase(next);
    setLevel(0);
    setWaiting("");
    setPending(0);
    setSourceRecovery(false);
    setTimeline(finishTimeline);
    if (next !== "paused") setMetadata((call) => call && { ...call, endedAt: new Date().toISOString() });
  }

  async function start(resume = false) {
    if (run.current !== null || !deviceId || !settings?.hasKey) return;
    const id = ++counter.current;
    run.current = id;
    initialPhase.current = "connecting";
    const offset = resume ? maxSequence.current : 0;
    const sampleOffset = resume ? maxSample.current : 0;
    const priorSamples = resume ? sentSamples : 0;
    let lastFirstCharacter = "";
    const evidenceBySequence = new Map<number, LineEvidence>();

    function updateEvidence(sequence: number, update: LineEvidence) {
      const prior = evidenceBySequence.get(sequence);
      if (prior && prior.revision > update.revision) return;
      const evidence = prior?.revision === update.revision ? { ...prior, ...update } : update;
      evidenceBySequence.set(sequence, evidence);
      // The pilot bounds pending audio and field work. Keep recent early
      // events around until the matching caption revision arrives.
      if (evidenceBySequence.size > 96) {
        evidenceBySequence.delete(Math.min(...evidenceBySequence.keys()));
      }
      setTimeline((prior) => receiveEvidence(prior, sequence, (line) => enrichLine(line, evidence)));
    }

    if (!resume) {
      const source = devices.find((device) => device.id === deviceId)?.name ?? "";
      const stamp = new Date().toISOString();
      const callId = crypto.randomUUID();
      setMetadata({ id: callId, beganAt: stamp, endedAt: "", customer: customer.trim(), source, accent, vocabulary: "" });
      setTimeline(emptyTimeline);
      setChecked(new Set());
      requestedAt.current.clear();
      setSentSamples(0);
      setLatency(null);
      setVocabulary(null);
      maxSequence.current = 0;
      maxSample.current = 0;
      setSaved(false);
      eventLog.current = [];
      usageTotals.current = { ...zeroUsage };
      usageReports.current = 0;
      log({ type: "start", runId: callId, model: settings.model, source, webviewMs: Math.round(performance.now()) });
    } else {
      log({ type: "resume", webviewMs: Math.round(performance.now()) });
    }
    showLine(null);
    setSheetOpen(false);
    setPopover(null);
    setStripOpen(false);
    goForm("live");
    setPhase("connecting");
    setError("");
    setStatus("");
    setLevel(0);
    setWaiting("");

    function handle(event: TranslationEvent) {
      if (run.current !== id) return;
      switch (event.type) {
        case "ready":
          setWaiting("");
          if (initialPhase.current !== "stopping") setPhase("ready");
          log(event);
          break;
        case "audio": setLevel(event.level); setSentSamples(priorSamples + event.sentSamples); break;
        case "pilotTiming": log({ ...event, sequence: offset + event.sequence }); break;
        case "serviceUsage": log(event); break;
        case "requested":
          requestedAt.current.set(offset + event.sequence, event.atMs);
          log({ ...event, sequence: offset + event.sequence });
          break;
        case "caption":
        case "pilotCaption": {
          const sequence = offset + event.sequence;
          const line = event.type === "caption" ? { ...baseLine, ...event, sequence }
            : { ...baseLine, ...event, sequence, startSample: event.startSample + sampleOffset, endSample: event.endSample + sampleOffset };
          const evidence = event.type === "pilotCaption" ? evidenceBySequence.get(sequence) : undefined;
          if (line.text) updateLine(evidence ? enrichLine(line, evidence) : line);
          const identity = [sequence, line.revision].join("/");
          if (identity !== lastFirstCharacter && hasChinese(line.text)) {
            lastFirstCharacter = identity;
            const requested = requestedAt.current.get(sequence);
            if (requested !== undefined) setLatency(Math.max(0, Math.round(event.atMs - requested)));
            log({ type: "delta", sequence, revision: line.revision, atMs: event.atMs });
          }
          if (event.finalText) {
            requestedAt.current.delete(sequence);
            log({ type: "final", sequence, revision: line.revision, atMs: event.atMs });
          }
          break;
        }
        case "sourceTranscript": {
          const sequence = offset + event.sequence;
          updateEvidence(sequence, { revision: event.revision, english: event.text });
          log({ type: event.type, sequence, atMs: event.atMs, revision: event.revision });
          break;
        }
        case "inquiryFields": {
          const sequence = offset + event.sequence;
          const fields = event.fields.map((field) => field.source ? {
            ...field,
            source: { ...field.source, sequence: field.source.sequence + offset,
              startSample: field.source.startSample + sampleOffset, endSample: field.source.endSample + sampleOffset },
          } : field);
          updateEvidence(sequence, { revision: event.revision, fields, inquiryStatus: event.status });
          log({ type: event.type, sequence, atMs: event.atMs, revision: event.revision, status: event.status, count: fields.length });
          break;
        }
        case "gap":
        case "pilotGap": {
          const sequence = offset + event.sequence;
          const first = event.type === "pilotGap" ? offset + event.firstSequence : sequence;
          for (const pending of requestedAt.current.keys()) {
            if (pending >= first && pending <= sequence) requestedAt.current.delete(pending);
          }
          const text = event.type === "pilotGap" ? `［片段 ${offset + event.firstSequence}–${sequence} 未译］` : "［此段未译］";
          updateLine({ ...baseLine, sequence, text, revision: Number.MAX_SAFE_INTEGER,
            startSample: event.type === "pilotGap" ? event.startSample + sampleOffset : null,
            endSample: event.type === "pilotGap" ? event.endSample + sampleOffset : null, gap: true, finalText: true });
          log({ ...event, sequence });
          break;
        }
        case "recovery": setWaiting(event.switching ? "准备备用翻译连接" : `正在重连 · 待译 ${(event.queuedMs / 1000).toFixed(1)} 秒`); log(event); break;
        case "restored": setWaiting(""); log(event); break;
        case "sourceStatus": setSourceRecovery(event.recovering); log(event); break;
        case "vocabulary":
          setVocabulary({ version: event.version, entries: event.entries });
          setMetadata((call) => call && call.vocabulary !== event.version ? { ...call, vocabulary: event.version } : call);
          log(event);
          break;
        case "queue":
          setPending(event.pending);
          log(event);
          break;
        case "usage":
          for (const key of usageKeys) usageTotals.current[key] += event[key];
          usageReports.current += 1;
          log(event);
          break;
        case "transportIssue":
        case "transportRtt": log(event); break;
        case "stopping": setPhase("stopping"); setLevel(0); break;
        case "paused": log(event); finish("paused"); break;
        case "stopped": log(event); finish("idle"); break;
        case "error": log({ type: event.type, code: event.code }); setError(event.message); finish("error"); break;
      }
    }
    try {
      await desktop.start({ deviceId, cloudVad, accent, customer: customer.trim() }, handle);
    } catch (reason) {
      if (run.current === id) { setError(String(reason)); finish("error"); }
    }
  }

  async function stop(pause = false) {
    if (phase === "paused" && !pause) { finish("idle"); return; }
    if (run.current === null || initialPhase.current === "stopping") return;
    initialPhase.current = "stopping";
    setPhase("stopping");
    try { await desktop.stop(pause); }
    catch (reason) { initialPhase.current = "ready"; setPhase("ready"); setError(String(reason)); }
  }

  async function togglePass(force?: boolean) {
    const enabled = force ?? !pass;
    try { await desktop.passthrough(enabled); setPass(enabled); }
    catch (reason) { setError(String(reason)); }
  }

  pendingAction.current = (action) => {
    if (action === "workbench") goForm("workbench");
    if (action === "passthrough") void togglePass();
    if (action === "unlock") setPass(false);
    if (action === "pause" && phase === "paused") void start(true);
    if (action === "copy" && visible) void copy(copyableLine(visible));
    if (action === "sourceHint") goForm("stage");
  };

  const placeholder = !settings?.supported ? "此环境不支持实时采音"
    : active ? "等待客户讲话…"
    : phase === "paused" ? "已暂停，继续翻译后恢复字幕"
    : form === "capsule" ? "接通后开始翻译"
    : "接通 WhatsApp 后开始翻译";

  const details = (
    <>
      <div className="pop-title">连接详情</div>
      <div className="pop-row"><span>状态</span><b>{stateText}</b></div>
      <div className="pop-row"><span>请求至首字</span><b>{latency === null ? "—" : `${latency} ms`}</b></div>
      <div className="pop-row"><span>待译队列</span><b>{pending} 段</b></div>
      <div className="pop-row"><span>已送音频</span><b>{clock(sentSamples / 24000)}</b></div>
      <div className="pop-row"><span>模型</span><b>{settings?.model ?? "—"}</b></div>
      <div className="pop-row" title={vocabulary?.version}><span>词表</span><b>{vocabulary ? `${vocabulary.entries} 条` : "未加载"}</b></div>
      <div className="pop-sep" />
      <button className="pop-action" onClick={copyDiagnostics}><Icon name="copy" />复制诊断</button>
    </>
  );

  const menu = (
    <>
      <button className="pop-item" onClick={() => goForm(form === "workbench" ? "live" : "workbench")}>
        <Icon name="workbench" />{form === "workbench" ? "回到字幕" : "询盘工作台"}
      </button>
      <button className="pop-item" disabled={!visible} onClick={() => {
        setPopover(null);
        if (visible) void copy(copyableLine(visible));
      }}>
        <Icon name={copied ? "check" : "copy"} />复制字幕
      </button>
      <button className="pop-item" onClick={() => { setPopover(null); void togglePass(); }}>
        <Icon name="cursor" />{pass ? "取消点击穿透" : "点击穿透"}
      </button>
      <div className="pop-sep" />
      {form !== "capsule" && (
        <button className="pop-item" onClick={() => goForm("capsule")}><Icon name="pill" />收起为胶囊</button>
      )}
      <button className="pop-item" onClick={() => { setPopover(null); setSheetOpen(true); }}><Icon name="settings" />设置…</button>
      <button className="pop-item" onClick={() => { setPopover(null); void desktop.hide(); }}><Icon name="hide" />隐藏窗口</button>
    </>
  );

  const sources = (
    <>
      <div className="pop-title">通话音源</div>
      {devices.map((device) => (
        <button
          key={device.id}
          className="pop-item"
          aria-selected={device.id === deviceId}
          onClick={() => { setDeviceId(device.id); setPopover(null); }}
        >
          <span>{device.id === "whatsapp" ? device.name : `系统声音 · ${device.name}`}</span>
          <span className="muted">{device.id === "whatsapp" ? "正在通话" : "回退模式"}</span>
          <Icon name="check" />
        </button>
      ))}
      {!devices.length && <p className="muted pad">未检测到音源</p>}
      <div className="pop-sep" />
      <button className="pop-action" disabled={refreshing} onClick={() => { setPopover(null); void refresh(); }}>
        <Icon name="refresh" />刷新音源
      </button>
    </>
  );

  return (
    <main
      className={demo ? (still ? "win demo still" : "win demo") : "win"}
      data-form={form}
      data-variant={locked ? "live" : "idle"}
      style={{
        width: demo ? frame.width : undefined,
        height: demo ? frame.height : undefined,
        "--caption-h": `${stageCaption}px`,
        "--extra-pad": `${pad}px`,
        "--pop-h": `${popH}px`,
      } as CSSProperties}
    >
      <div className="win-material" data-tauri-drag-region />

      <header className="titlebar region r-stage r-workbench" data-tauri-drag-region="deep">
        <span className="brand">
          <span className="logo" aria-hidden="true"><i /><i /><i /><i /></span>
          AgroBridge Live
        </span>
        {demo && <span className="demo-label">模拟演示</span>}
        <span className="spacer" />
        <StatusPill
          phase={tone}
          text={stateText}
          label="连接详情"
          pop="status"
          expanded={popover?.name === "status"}
          onClick={(event) => openPopover("status", event.currentTarget)}
        />
        <button className="icon-btn" aria-label="设置" onClick={() => setSheetOpen(true)}>
          <Icon name="settings" />
        </button>
        <button className="icon-btn" data-pop="menu" aria-label="更多" onClick={(event) => openPopover("menu", event.currentTarget)}>
          <Icon name="more" />
        </button>
      </header>

      <div className="statusrow region r-live" data-tauri-drag-region="deep">
        <StatusPill
          phase={tone}
          text={stateText}
          latency={latency}
          label="连接详情"
          expanded={strip}
          onClick={() => setStripOpen((prior) => !prior)}
        />
        <span className="chip">{accentLabels[accent]}</span>
        {vocabulary && <span className="chip" title={vocabulary.version}>词表 {vocabulary.entries} 条</span>}
        <span className="spacer" />
        <Wave level={level} active={active} />
        <button className="icon-btn" aria-label="收起为胶囊" onClick={() => goForm("capsule")}><Icon name="pill" /></button>
        <button className="icon-btn" data-pop="menu" aria-label="更多" onClick={(event) => openPopover("menu", event.currentTarget)}>
          <Icon name="more" />
        </button>
      </div>

      {strip && (
        <div className="statusstrip region r-live">
          <span className="kv">请求至首字<b>{latency === null ? "—" : `${latency} ms`}</b></span>
          <span className="kv">待译队列<b>{pending} 段</b></span>
          <span className="kv">已送音频<b>{clock(sentSamples / 24000)}</b></span>
          <span className="kv">模型<b className="ellipsis">{settings?.model ?? "—"}</b></span>
          <span className="kv">词表<b>{vocabulary ? `${vocabulary.entries} 条` : "未加载"}</b></span>
          <button className="pop-action" onClick={copyDiagnostics}><Icon name="copy" />复制诊断</button>
        </div>
      )}

      <div className="capsule-hit region r-capsule" data-tauri-drag-region="deep" />
      <div className="capsulebar region r-capsule" data-tauri-drag-region="deep">
        <StatusPill phase={tone} text={locked ? "同传中" : "待机"} />
        <Wave level={level} active={active} />
      </div>
      <div className="capsule-actions region r-capsule">
        {pass
          ? <span className="lockchip"><Icon name="lock" />穿透中</span>
          : locked
            ? <button className="icon-btn" aria-label="展开字幕" onClick={() => goForm("live")}><Icon name="up" /></button>
            : (
              <button className="btn primary compact" disabled={!canStart} onClick={() => void start()}>
                {phase === "error" ? "重新开始" : "开始翻译"}
              </button>
            )}
      </div>

      <Caption
        current={visible}
        previous={previous}
        size={display.textSize}
        english={display.english}
        placeholder={placeholder}
        innerRef={captionInner}
      />

      <div className="controls region r-live" data-tauri-drag-region="deep">
        {phase === "paused" ? (
          <button className="btn compact" onClick={() => void start(true)}><Icon name="play" />继续翻译</button>
        ) : (
          <button className="btn compact" onClick={() => void stop(true)} disabled={phase === "stopping"}>
            <Icon name="pause" />暂停
          </button>
        )}
        <button className="btn compact stop" onClick={() => void stop()} disabled={phase === "stopping"}>结束翻译</button>
        <span className="spacer" />
        <button className={pass ? "tool on" : "tool"} onClick={() => void togglePass()}><Icon name="cursor" />穿透</button>
        <button className="tool" onClick={() => goForm("workbench")}><Icon name="workbench" />工作台</button>
        <button className="tool" disabled={!visible} onClick={() => visible && void copy(copyableLine(visible))}>
          <Icon name={copied ? "check" : "copy"} />复制
        </button>
      </div>

      <section className="setup region r-stage" aria-label="通话翻译控制">
        <div className="card">
          <div className="row">
            <span className="k">通话音源</span>
            <button
              className="picker"
              data-pop="source"
              disabled={locked || refreshing || !devices.length}
              aria-expanded={popover?.name === "source"}
              onClick={(event) => openPopover("source", event.currentTarget)}
            >
              <span className="ellipsis">{deviceLabel}</span>
              <Icon name="chevron" />
            </button>
            <button className="icon-btn" aria-label="刷新音源" disabled={locked || refreshing} onClick={() => void refresh()}>
              <Icon name="refresh" />
            </button>
          </div>
          <div className="row">
            <span className="k">客户</span>
            <input
              className="field"
              value={customer}
              maxLength={96}
              disabled={locked}
              onChange={(event) => setCustomer(event.target.value)}
              placeholder="可选，如 Karachi Agro"
            />
          </div>
          <div className="row">
            <span className="k">口音</span>
            <Segmented
              label="口音"
              value={accent}
              options={accents}
              onChange={(next) => {
                setAccent(next);
                desktop.accent(next).catch((reason) => setError(String(reason)));
              }}
            />
          </div>
          <div className="row">
            <span className="k">分句</span>
            <Segmented
              label="分句"
              value={cloudVad ? "cloud" : "local"}
              options={segmentation}
              onChange={(next) => setCloudVad(next === "cloud")}
            />
          </div>
        </div>
        <div className="cta">
          {phase === "paused" ? (
            <>
              <button className="btn primary" onClick={() => void start(true)}>继续翻译</button>
              <button className="btn" onClick={() => void stop()}>结束翻译</button>
            </>
          ) : active ? (
            <>
              <button className="btn" onClick={() => void stop(true)} disabled={phase === "stopping"}>暂停</button>
              <button className="btn stop" onClick={() => void stop()} disabled={phase === "stopping"}>结束翻译</button>
            </>
          ) : (
            <button className="btn primary" onClick={() => void start()} disabled={!canStart}>
              {phase === "error" ? "重新开始" : "开始翻译"}
            </button>
          )}
        </div>
        <div className="display-options">
          <span className="opt">英文核对<Switch label="英文核对" checked={display.english} onChange={(english) => patchDisplay({ english })} /></span>
          {settings?.detectSource && (
            <span className="opt">通话提醒<Switch label="通话提醒" checked={autoWake} onChange={setAutoWake} /></span>
          )}
          <span className="opt">字号<Segmented label="字幕字号" value={display.textSize} options={sizes} onChange={(textSize) => patchDisplay({ textSize })} /></span>
          <span className="opt">透明度<Slider label="窗口透明度" value={display.opacity} min={40} max={98} onChange={(opacity) => patchDisplay({ opacity })} /></span>
        </div>
      </section>

      <div className="workbench-host region r-workbench">
        {openedWorkbench && (
          <Workbench
            lines={lines}
            entries={entries}
            selected={shown}
            select={showLine}
            check={check}
            saved={saved}
            record={record}
            call={metadata}
            seconds={Math.floor(maxSample.current / 24000)}
            copy={copyFromWorkbench}
            report={report}
            onClose={closeWorkbench}
          />
        )}
      </div>

      <div className="extra" ref={extraRef} data-tauri-drag-region="deep">
        {bannerOn && banner && (
          <Banner
            tone={banner.tone}
            text={banner.text}
            action={banner.action}
            onDismiss={banner.dismiss ? () => setDismissed(banner.key) : undefined}
          />
        )}
      </div>

      <div className={sheetOpen ? "scrim open" : "scrim"} onClick={() => setSheetOpen(false)} />
      <Sheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        title="设置"
        maxHeight={Math.max(0, frame.height - (form === "live" ? 24 : 104))}
        onNatural={onSheetNatural}
      >
        {settings && (
          <SettingsSheet
            settings={settings}
            customer={customer}
            locked={locked}
            vocabulary={vocabulary}
            display={display}
            onDisplay={patchDisplay}
            onKeyChange={(hasKey) => setSettings((prior) => prior && { ...prior, hasKey })}
            report={report}
          />
        )}
      </Sheet>

      <Popover open={popover?.name === "status"} anchor={popover?.anchor ?? null} onClose={() => setPopover(null)} minWidth={240}>
        {details}
      </Popover>
      <Popover open={popover?.name === "menu"} anchor={popover?.anchor ?? null} onClose={() => setPopover(null)} minWidth={210}>
        {menu}
      </Popover>
      <Popover open={popover?.name === "source"} anchor={popover?.anchor ?? null} onClose={() => setPopover(null)} minWidth={320}>
        {sources}
      </Popover>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
