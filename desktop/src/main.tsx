import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { demo, desktop, type CallSignal, type Device, type Settings, type TranslationEvent, type WindowMode } from "./desktop";
import { assembleInquiry, type Accent, type Call, type Line } from "./inquiry";
import { Preferences } from "./preferences";
import { Workbench } from "./workbench";
import "./style.css";

type Phase = "idle" | "connecting" | "ready" | "stopping" | "paused" | "error";
type Diagnostic = { type: string; [field: string]: number | string | boolean | null };
const phaseText: Record<Phase, string> = {
  idle: "待机", connecting: "连接中", ready: "已就绪", stopping: "正在结束", paused: "已暂停", error: "会话中断",
};
const baseLine = { revision: 1, startSample: null, endSample: null, english: "", fields: [], gap: false };
const zeroUsage = { input: 0, output: 0, cached: 0, audioInput: 0, textInput: 0,
  cachedAudio: 0, cachedText: 0, audioOutput: 0, textOutput: 0 };
const usageKeys = Object.keys(zeroUsage) as (keyof typeof zeroUsage)[];

function captionText(line: Line | undefined) {
  if (!line) return null;
  const terms = new Map<string, string>();
  for (const field of line.fields) {
    const group = ["quantity", "packaging", "price", "concentration"].includes(field.kind) ? "quantity"
      : ["port", "document", "tradeTerm"].includes(field.kind) ? "trade" : "product";
    for (const term of [field.value, field.raw, field.display ?? ""]) {
      if (term.trim() && Array.from(term).length >= 2) terms.set(term, group);
    }
  }
  const aliases = [...terms.keys()].sort((a, b) => b.length - a.length);
  if (!aliases.length) return line.text;
  const escape = (term: string) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return line.text.split(new RegExp(`(${aliases.map(escape).join("|")})`, "g"))
    .map((part, index) => terms.has(part) ? <mark key={index} data-kind={terms.get(part)}>{part}</mark> : part);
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
  const [lines, setLines] = useState<Line[]>([]);
  const [checked, setChecked] = useState(new Set<string>());
  const [shown, showLine] = useState<number | null>(null);
  const [level, setLevel] = useState(0);
  const [pending, setPending] = useState(0);
  const [sentSamples, setSentSamples] = useState(0);
  const [accent, setAccent] = useState<Accent>("general");
  const [customer, setCustomer] = useState("");
  const [cloudVad, setCloudVad] = useState(false);
  const [autoWake, setAutoWake] = useState(false);
  const [callHint, setCallHint] = useState<CallSignal>("none");
  const [english, showEnglish] = useState(true);
  const [textSize, setTextSize] = useState("normal");
  const [opacity, setOpacity] = useState(98);
  const [pass, setPass] = useState(false);
  const [mode, setMode] = useState<WindowMode>("default");
  const [preferences, showPreferences] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [saved, setSaved] = useState(false);
  const [metadata, setMetadata] = useState<Omit<Call, "lines" | "inquiry"> | null>(null);

  const run = useRef<number | null>(null);
  const counter = useRef(0);
  const eventLog = useRef<Diagnostic[]>([]);
  const usageTotals = useRef({ ...zeroUsage });
  const usageReports = useRef(0);
  const painted = useRef(new Set<number>());
  const pendingAction = useRef<(action: string) => void>(() => {});
  const maxSequence = useRef(0);
  const maxSample = useRef(0);
  const initialPhase = useRef<Phase>("idle");
  const active = phase === "ready" || phase === "connecting" || phase === "stopping";
  const locked = active || phase === "paused";
  const visible = shown === null ? lines.at(-1) : lines.find((line) => line.sequence === shown);
  const previous = shown === null ? lines.at(-2) : undefined;
  const paintedSequence = visible && !visible.gap && /\p{Script=Han}/u.test(visible.text) ? visible.sequence : null;
  const entries = useMemo(() => assembleInquiry(lines, checked), [lines, checked]);
  const record = useMemo(() => metadata?.endedAt && lines.some((line) => line.finalText)
    ? { ...metadata, lines: lines.filter((line) => line.finalText), inquiry: entries }
    : null, [metadata, lines, entries]);

  function log(value: Diagnostic) {
    eventLog.current.push({ webviewMs: Math.round(performance.now()), ...value });
    // Keep the opening samples for comparison with long-call tail latency.
    if (eventLog.current.length > 32_000) eventLog.current.splice(256, 512);
  }

  function copyDiagnostics() {
    const summary = { type: "summary", beganAt: metadata?.beganAt, endedAt: metadata?.endedAt,
      sentSamples, usageReports: usageReports.current, ...usageTotals.current };
    void copy(JSON.stringify([...eventLog.current, summary], null, 2));
  }

  function chooseMode(next: WindowMode) {
    setMode(next);
    desktop.windowMode(next).catch((error) => setError(String(error)));
  }

  function report(message: string) {
    if (message === "纪要已加密保存。") setSaved(true);
    if (message === "历史纪要已清除。") setSaved(false);
    setStatus(message);
  }

  useEffect(() => {
    let mounted = true;
    desktop.settings().then((loaded) => {
      if (!mounted) return;
      setSettings(loaded);
      showPreferences(loaded.supported && !loaded.hasKey);
      if (loaded.supported) void refresh();
    }).catch((error) => setError(String(error)));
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
            chooseMode("default");
            desktop.wake().catch((error) => setError(String(error)));
          }
        }
      } catch { if (watching) setCallHint("none"); }
      finally { request = false; }
    }, 750);
    return () => { watching = false; window.clearInterval(task); };
  }, [autoWake, locked, deviceId]);

  useEffect(() => {
    const update = window.setTimeout(() => {
      desktop.opacity(opacity).catch((error) => setError(String(error)));
    }, 80);
    return () => window.clearTimeout(update);
  }, [opacity]);

  useLayoutEffect(() => {
    const id = run.current;
    if (paintedSequence === null || painted.current.has(paintedSequence) || id === null || shown !== null) return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame((now) => {
        if (id !== run.current || painted.current.has(paintedSequence)) return;
        painted.current.add(paintedSequence);
        log({ type: "paintOpportunity", sequence: paintedSequence, webviewMs: Math.round(now) });
      });
    });
    return () => { cancelAnimationFrame(first); cancelAnimationFrame(second); };
  }, [paintedSequence, shown]);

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
    setLines((prior) => {
      const index = prior.findIndex((item) => item.sequence === line.sequence);
      if (index >= 0) {
        if (prior[index].finalText || prior[index].revision > line.revision) return prior;
        return [...prior.slice(0, index), line, ...prior.slice(index + 1)];
      }
      return [...prior, line].sort((a, b) => a.sequence - b.sequence);
    });
  }

  function finish(phase: Phase) {
    run.current = null;
    setPhase(phase);
    setLevel(0);
    setWaiting("");
    setPending(0);
    setSourceRecovery(false);
    setLines((prior) => prior.map((line) => line.finalText ? line
      : { ...line, text: "［此段未译］", english: "", fields: [], finalText: true, gap: true }));
    if (phase !== "paused") setMetadata((record) => record && { ...record, endedAt: new Date().toISOString() });
  }

  async function start(resume = false) {
    if (run.current !== null || !deviceId || !settings?.hasKey) return;
    const id = ++counter.current;
    run.current = id;
    initialPhase.current = "connecting";
    const offset = resume ? maxSequence.current : 0;
    const sampleOffset = resume ? maxSample.current : 0;
    const priorSamples = resume ? sentSamples : 0;
    const firstDeltas = new Set<number>();
    if (!resume) {
      const source = devices.find((device) => device.id === deviceId)?.name ?? "";
      const stamp = new Date().toISOString();
      const callId = crypto.randomUUID();
      setMetadata({ id: callId, beganAt: stamp, endedAt: "", customer: customer.trim(), source, accent, vocabulary: "" });
      setLines([]);
      setChecked(new Set());
      painted.current.clear();
      setSentSamples(0);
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
    showPreferences(false);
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
        case "requested": log({ ...event, sequence: offset + event.sequence }); break;
        case "caption":
        case "pilotCaption": {
          const sequence = offset + event.sequence;
          const line = event.type === "caption" ? { ...baseLine, ...event, sequence }
            : { ...event, sequence, gap: false, startSample: event.startSample + sampleOffset, endSample: event.endSample + sampleOffset };
          if (line.text) updateLine(line);
          if (event.finalText) log({ type: "final", sequence, atMs: event.atMs });
          else if (!firstDeltas.has(sequence) && /\p{Script=Han}/u.test(line.text)) {
            firstDeltas.add(sequence);
            log({ type: "delta", sequence, atMs: event.atMs });
          }
          break;
        }
        case "gap":
        case "pilotGap": {
          const sequence = offset + event.sequence;
          const text = event.type === "pilotGap" ? `［片段 ${offset + event.firstSequence}–${sequence} 未译］` : "［此段未译］";
          updateLine({ ...baseLine, sequence, text, revision: Number.MAX_SAFE_INTEGER,
            startSample: event.type === "pilotGap" ? event.startSample + sampleOffset : null,
            endSample: event.type === "pilotGap" ? event.endSample + sampleOffset : null, gap: true, finalText: true });
          if (event.type === "pilotGap") setLines((prior) => prior.filter((line) => line.finalText
            || line.sequence < offset + event.firstSequence || line.sequence >= sequence));
          log({ ...event, sequence });
          break;
        }
        case "recovery": setWaiting(event.switching ? "准备备用翻译连接" : `正在重连 · 待译 ${(event.queuedMs / 1000).toFixed(1)} 秒`); log(event); break;
        case "restored": setWaiting(""); log(event); break;
        case "sourceStatus": setSourceRecovery(event.recovering); log(event); break;
        case "vocabulary":
          setMetadata((record) => record && record.vocabulary !== event.version ? { ...record, vocabulary: event.version } : record);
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
        case "transportRtt":
          log(event);
          break;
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

  async function copy(text: string) {
    try { await desktop.copy(text); report("已复制。"); }
    catch (reason) { setError(String(reason)); }
  }

  async function togglePass(force?: boolean) {
    const enabled = force ?? !pass;
    try { await desktop.passthrough(enabled); setPass(enabled); }
    catch (reason) { setError(String(reason)); }
  }

  pendingAction.current = (action) => {
    if (action === "workbench") chooseMode("workbench");
    if (action === "passthrough") void togglePass();
    if (action === "unlock") setPass(false);
    if (action === "pause" && phase === "paused") void start(true);
    if (action === "copy" && visible) void copy([visible.text, visible.english].filter(Boolean).join("\n"));
    if (action === "sourceHint") chooseMode("default");
  };

  const stateText = sourceRecovery ? "正在重新识别音源" : waiting || phaseText[phase];

  return <main className="app" data-view={mode} data-size={textSize}>
    <header className="header">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true"><i /><i /><i /><i /></span>
        <h1>AgroBridge Live</h1>
        {demo && <span className="demo-label">模拟演示</span>}
      </div>
      <div className="header-controls">
        <span className="status" data-phase={phase} role="status"><i />{stateText}</span>
        {mode !== "default" && <button className="link-button" onClick={() => chooseMode("default")}>展开控制</button>}
      </div>
    </header>
    {mode !== "capsule" && <section className="transcript" aria-label="简体中文字幕"
      style={demo ? { backgroundColor: `rgba(17,27,41,${opacity / 100})` } : undefined}>
      <div className="transcript-top">
        <span>{cloudVad ? "EN → 简体中文" : "简体中文字幕"}{pending > 1 ? ` · 待译 ${pending} 段` : ""}</span>
        <span className="audio-status"><span>{pass ? "点击穿透" : devices.find(({ id }) => id === deviceId)?.name}</span>
          <meter aria-label="采音电平" className="meter" min={0} max={1} value={Math.min(1, Math.sqrt(level) * 2.6)} /></span>
      </div>
      <div className="lines">
        {mode !== "workbench" && <div className="previous">{previous?.text}</div>}
        <div className={visible ? "current" : "placeholder"} aria-live="polite">
          {captionText(visible) ?? (phase === "ready" ? "等待客户讲话…" : "接通 WhatsApp 后开始翻译")}
          {visible && !visible.finalText && active && <span className="caret" aria-hidden="true" />}
        </div>
        {english && visible?.english && <div className="english"><small>英文核对</small> {visible.english}</div>}
      </div>
    </section>}
    {mode !== "capsule" && mode !== "captions" && <>
      {settings && !settings.supported ? <p className="notice">请在 Windows 或 macOS 桌面应用中使用实时采音。</p> :
        <section className="controls" aria-label="通话翻译控制">
          <div className="device-control">
            <label htmlFor="device">通话音源</label>
            <div className="device-picker">
              <select id="device" disabled={locked || refreshing || !devices.length} value={deviceId}
                onChange={(event) => setDeviceId(event.target.value)}>
                {!devices.length && <option value="">未检测到音源</option>}
                {devices.map(({ id, name }) => <option key={id} value={id}>{id === "whatsapp" ? name : `系统声音 · ${name}`}</option>)}
              </select>
              <button type="button" className="quiet" onClick={refresh} disabled={!settings || locked || refreshing}>刷新</button>
            </div>
          </div>
          {phase === "paused" ? <>
            <button className="start" onClick={() => start(true)}>继续翻译</button>
            <button className="end" onClick={() => stop()}>结束翻译</button>
          </> : active ? <>
            <button className="quiet" onClick={() => stop(true)} disabled={phase === "stopping"}>暂停</button>
            <button className="end" onClick={() => stop()} disabled={phase === "stopping"}>结束翻译</button>
          </> : <button className="start" onClick={() => start()} disabled={!settings?.hasKey || !deviceId || refreshing}>
            {phase === "error" ? "重新开始" : "开始翻译"}
          </button>}
        </section>}
      {callHint !== "none" && <p className="notice">{callHint === "incoming" ? "检测到 WhatsApp 来电。接通后可开始翻译。" : "检测到 WhatsApp 通话，可以开始翻译。"}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {status && <p className="notice" role="status">{status}</p>}
      {settings?.supported && <>
        <section className="options" aria-label="客户与翻译设置">
          <label>客户<input value={customer} maxLength={96} disabled={locked} onChange={(event) => setCustomer(event.target.value)} placeholder="可选" /></label>
          <label>口音<select value={accent} onChange={(event) => {
            const next = event.target.value as Accent;
            setAccent(next);
            desktop.accent(next).catch((error) => setError(String(error)));
          }}><option value="general">通用</option><option value="pakistan">巴基斯坦</option><option value="middleEast">中东</option></select></label>
          <label>分句<select value={cloudVad ? "cloud" : "local"} disabled={locked} onChange={(event) => setCloudVad(event.target.value === "cloud")}>
            <option value="local">本地 · 双语询盘</option><option value="cloud">云端 · 中文字幕</option>
          </select></label>
        </section>
        <div className="display-options">
          <label><input type="checkbox" checked={english} onChange={(event) => showEnglish(event.target.checked)} /> 英文核对</label>
          {settings.detectSource && <label><input type="checkbox" checked={autoWake} onChange={(event) => setAutoWake(event.target.checked)} /> 通话提醒</label>}
          <label>字号<select value={textSize} onChange={(event) => setTextSize(event.target.value)}>
            <option value="small">小</option><option value="normal">中</option><option value="large">大</option></select></label>
          <label>窗口透明度<input type="range" min={40} max={98} value={opacity} onChange={(event) => setOpacity(+event.target.value)} /></label>
        </div>
        <footer className="footer">
          <div className="view-actions">
            <button className="link-button" onClick={() => chooseMode(locked ? "captions" : "capsule")}>{locked ? "精简字幕" : "收起待机"}</button>
            <button className="link-button" onClick={() => chooseMode(mode === "workbench" ? "default" : "workbench")}>
              {mode === "workbench" ? "关闭工作台" : "询盘工作台"}
            </button>
            <button className="link-button" onClick={() => togglePass()} disabled={pass}>点击穿透</button>
            <button className="link-button" onClick={() => showPreferences((value) => !value)} disabled={locked}>
              {settings.team ? "团队网关" : "OpenAI Realtime"} · 设置
            </button>
          </div>
          {!!eventLog.current.length && <div className="diagnostics">
            <span>已送 {Math.floor(sentSamples / 24000)} 秒</span>
            <button className="link-button" onClick={copyDiagnostics}>复制诊断</button>
          </div>}
        </footer>
        {preferences && !locked && <Preferences settings={settings} customer={customer} onKeyChange={(hasKey) => {
          setSettings((prior) => prior && { ...prior, hasKey });
        }} report={report} />}
      </>}
      {mode === "workbench" && <Workbench lines={lines} entries={entries} selected={shown} select={showLine}
        check={(id) => {
          setSaved(false);
          setChecked((prior) => { const next = new Set(prior); if (next.has(id)) next.delete(id); else next.add(id); return next; });
        }} saved={saved} record={record} copy={copy} report={report} />}
    </>}
  </main>;
}

createRoot(document.getElementById("root")!).render(<App />);
