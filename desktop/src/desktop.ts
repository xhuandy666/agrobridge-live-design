import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { assembleInquiry, type Accent, type Call, type Field, type InquiryStatus, type Line } from "./inquiry";

export type CallSignal = "none" | "incoming" | "connected";
export type Device = { id: string; name: string; isDefault: boolean };
export type Settings = { supported: boolean; hasKey: boolean; model: string; team: boolean; detectSource: boolean };
export type StartOptions = { deviceId: string; cloudVad: boolean; accent: Accent; customer: string };
export type Anchor = "bottom" | "top" | "center" | "topRight";
export type TranslationEvent =
  | { type: "ready"; model: string; atMs: number }
  | { type: "audio"; level: number; sentSamples: number }
  | { type: "requested"; sequence: number; atMs: number; vadStartMs: number | null; vadEndMs: number | null }
  | { type: "pilotTiming"; sequence: number; revision: number; stage: string; atMs: number }
  | { type: "serviceUsage"; service: "transcription" | "inquiry"; input: number | null;
      output: number | null; cached: number; seconds: number | null }
  | { type: "caption"; sequence: number; text: string; finalText: boolean; atMs: number }
  | { type: "pilotCaption"; sequence: number; revision: number; startSample: number; endSample: number;
      text: string; finalText: boolean; atMs: number }
  | { type: "sourceTranscript"; sequence: number; revision: number; text: string; atMs: number }
  | { type: "inquiryFields"; sequence: number; revision: number; status: InquiryStatus; fields: Field[]; atMs: number }
  | { type: "gap"; sequence: number; atMs: number }
  | { type: "pilotGap"; sequence: number; firstSequence: number; startSample: number; endSample: number }
  | { type: "recovery"; queuedMs: number; switching: boolean }
  | { type: "restored"; model: string }
  | { type: "sourceStatus"; recovering: boolean }
  | { type: "usage"; input: number; output: number; cached: number; audioInput: number;
      textInput: number; cachedAudio: number; cachedText: number; audioOutput: number; textOutput: number }
  | { type: "queue"; pending: number; bufferedMs: number }
  | { type: "transportRtt"; millis: number }
  | { type: "transportIssue"; code: string; atMs: number }
  | { type: "vocabulary"; version: string; entries: number; characters: number; tokens: number }
  | { type: "error"; message: string; code: string }
  | { type: "stopping" | "stopped" | "paused" };

export type Preview = { file: string; version: string; customer: string; added: number; duplicates: number;
  valid: number; ambiguous: string[]; errors: string[] };
export type Summary = { id: string; customer: string; beganAt: string; preview: string; lineCount: number };
export type Binding = { action: string; keys: string; registered: boolean };

const params = new URLSearchParams(location.search);
export const demo = import.meta.env.DEV && !isTauri() && params.has("demo");
const instant = demo && params.has("shot");
const model = "gpt-realtime-2.1-mini";
const mockSettings = { supported: demo, hasKey: demo, model, team: false, detectSource: demo };
let demoTimers: number[] = [];
let demoPump = 0;
let demoHandler: ((event: TranslationEvent) => void) | undefined;

const field = (product: string, kind: Field["kind"], value: string, unit: string, raw: string, evidence: string,
  display: string, extra: Partial<Field> = {}): Field =>
  ({ product, kind, value, unit, raw, evidence, display, uncertain: false, question: false, correction: false,
    conditional: false, ...extra });

const fixtures: { text: string; english: string; fields: Field[] }[] = [
  { text: "我们需要 15 吨氟虫腈。", english: "We need 15 tonnes of Fipronil.", fields: [
    field("Fipronil", "product", "Fipronil", "", "氟虫腈", "Fipronil", "氟虫腈"),
    field("Fipronil", "quantity", "15", "tonnes", "15 吨", "15 tonnes of Fipronil", "15 吨"),
  ] },
  { text: "抱歉，氟虫腈是 50 吨。", english: "Sorry, make that 50 tonnes of Fipronil.", fields: [
    field("Fipronil", "quantity", "50", "tonnes", "50 吨", "50 tonnes of Fipronil", "50 吨", { correction: true }),
  ] },
  { text: "草铵膦需要 8 吨。", english: "Also Glufosinate, 8 tonnes.", fields: [
    field("Glufosinate", "product", "Glufosinate", "", "草铵膦", "Glufosinate", "草铵膦"),
    field("Glufosinate", "quantity", "8", "tonnes", "8 吨", "8 tonnes", "8 吨"),
  ] },
  { text: "草铵膦要 200 克每升的悬浮剂。", english: "Glufosinate 200 g/L SL please.", fields: [
    field("Glufosinate", "concentration", "200", "g/L", "200 克每升", "200 g/L", "200 克每升"),
    field("Glufosinate", "formulation", "SL", "", "悬浮剂", "SL", "悬浮剂"),
  ] },
  { text: "氟虫腈 5% 的颗粒剂。", english: "Fipronil 5% GR.", fields: [
    field("Fipronil", "concentration", "5", "%", "5%", "5%", "5%"),
    field("Fipronil", "formulation", "GR", "", "颗粒剂", "GR", "颗粒剂"),
  ] },
  { text: "包装用 25 公斤的袋子。", english: "Packing in 25 kg bags.", fields: [
    field("Fipronil", "packaging", "25 kg bags", "", "25 公斤的袋子", "25 kg bags", "25 公斤的袋子"),
  ] },
  { text: "吡虫啉 70% 可湿性粉剂，3 吨。", english: "Imidacloprid 70% WP, 3 tonnes.", fields: [
    field("Imidacloprid", "product", "Imidacloprid", "", "吡虫啉", "Imidacloprid", "吡虫啉"),
    field("Imidacloprid", "concentration", "70", "%", "70%", "70%", "70%"),
    field("Imidacloprid", "formulation", "WP", "", "可湿性粉剂", "WP", "可湿性粉剂"),
    field("Imidacloprid", "quantity", "3", "tonnes", "3 吨", "3 tonnes", "3 吨"),
  ] },
  { text: "目的港是卡拉奇。", english: "Destination port is Karachi.", fields: [
    field("", "port", "Karachi", "", "卡拉奇", "Karachi", "卡拉奇"),
  ] },
  { text: "条款按 CIF。", english: "CIF terms.", fields: [
    field("", "tradeTerm", "CIF", "", "CIF", "CIF", "CIF"),
  ] },
  { text: "价格每公斤 12 美元。", english: "Price is USD 12 per kg.", fields: [
    field("Fipronil", "price", "12", "USD/kg", "每公斤 12 美元", "USD 12 per kg", "每公斤 12 美元", { uncertain: true }),
  ] },
  { text: "请把原产地证发给我。", english: "Please send me the certificate of origin.", fields: [
    field("", "document", "Certificate of origin", "", "原产地证", "certificate of origin", "原产地证", { question: true }),
  ] },
  { text: "付款用即期信用证。", english: "Payment by LC at sight.", fields: [
    field("", "document", "Letter of credit at sight", "", "即期信用证", "LC at sight", "即期信用证"),
  ] },
];

const demoLines: Line[] = fixtures.map(({ text, english, fields }, index) => {
  const span = { sequence: index + 1, revision: 1, startSample: index * 48000, endSample: (index + 1) * 48000 };
  const encoder = new TextEncoder();
  return {
    ...span, text, english, gap: false, finalText: true,
    fields: fields.map((item) => {
      const position = english.indexOf(item.evidence);
      const startByte = encoder.encode(english.slice(0, position)).length;
      return {
        ...item, polarity: "affirmative",
        source: position < 0 ? undefined : { ...span, startByte, endByte: startByte + encoder.encode(item.evidence).length },
      };
    }),
  };
});

const demoHistory: Call = {
  id: "demo-history",
  customer: "Al-Noor Trading",
  source: "WhatsApp 模拟音源",
  beganAt: new Date(Date.now() - 86_400_000).toISOString(),
  endedAt: new Date(Date.now() - 86_400_000 + 372_000).toISOString(),
  accent: "middleEast",
  vocabulary: "gb4839-2025-reference-1",
  lines: demoLines.slice(0, 7),
  inquiry: assembleInquiry(demoLines.slice(0, 7), new Set()),
};

let demoRecords: Call[] = [demoHistory];

const demoBindings: Binding[] = [
  { action: "visibility", keys: "Alt+Space", registered: true },
  { action: "passthrough", keys: "Alt+S", registered: true },
  { action: "workbench", keys: "Alt+W", registered: true },
  { action: "copy", keys: "Alt+C", registered: true },
  { action: "pause", keys: "Alt+P", registered: true },
];

function stopDemoFeed() {
  demoTimers.forEach(clearTimeout);
  demoTimers = [];
  window.clearInterval(demoPump);
  demoPump = 0;
}

export const desktop = {
  settings: () => isTauri() ? invoke<Settings>("settings") : Promise.resolve({ ...mockSettings }),
  devices: () => demo
    ? Promise.resolve([
      { id: "whatsapp", name: "WhatsApp 进程", isDefault: true },
      { id: "speakers", name: "扬声器", isDefault: false },
      { id: "headset", name: "耳机", isDefault: false },
    ])
    : invoke<Device[]>("playback_devices"),
  activeSource: () => demo ? Promise.resolve<CallSignal>("none") : invoke<CallSignal>("active_source"),
  saveKey: async (apiKey: string) => {
    if (demo) mockSettings.hasKey = true;
    else await invoke("save_key", { apiKey });
  },
  clearKey: async () => {
    if (demo) mockSettings.hasKey = false;
    else await invoke("clear_key");
  },
  start: async (options: StartOptions, handle: (event: TranslationEvent) => void) => {
    if (!demo) {
      const events = new Channel<TranslationEvent>(handle);
      try {
        await invoke("start_translation", { options, events });
      } catch (error) {
        events.onmessage = () => {};
        throw error;
      }
      return;
    }
    demoHandler = handle;
    const send = (at: number, event: TranslationEvent) => {
      if (instant) handle(event);
      else demoTimers.push(window.setTimeout(() => handle(event), at));
    };
    send(350, { type: "ready", model, atMs: 350 });
    send(420, { type: "vocabulary", version: "gb4839-2025-reference-1/customer-karachi-agro-2", entries: 812, characters: 0, tokens: 0 });
    send(440, { type: "queue", pending: 0, bufferedMs: 0 });
    for (const [index, fixture] of demoLines.entries()) {
      const sequence = index + 1;
      const at = 850 + index * 1050;
      const timing = { sequence, revision: 1, startSample: index * 48000, endSample: sequence * 48000 };
      send(at, { type: "requested", sequence, atMs: at, vadStartMs: null, vadEndMs: null });
      send(at + 380, { type: "pilotCaption", ...timing, text: fixture.text.slice(0, 4),
        finalText: false, atMs: at + 380 });
      send(at + 480, { type: "sourceTranscript", ...timing, text: fixture.english, atMs: at + 480 });
      send(at + 620, { type: "pilotCaption", ...timing, text: fixture.text, finalText: true, atMs: at + 620 });
      send(at + 750, { type: "inquiryFields", ...timing, fields: fixture.fields, status: "completed", atMs: at + 750 });
    }
    if (instant) {
      handle({ type: "audio", level: 0.19, sentSamples: 576_000 });
      return;
    }
    send(700, { type: "audio", level: 0.19, sentSamples: 1920 });
    demoPump = window.setInterval(() => {
      demoHandler?.({ type: "audio", level: 0.05 + 0.2 * Math.abs(Math.sin(performance.now() / 900)), sentSamples: 1920 });
    }, 120);
  },
  stop: async (pause = false) => {
    if (!demo) {
      await invoke("stop_translation", { pause });
      return;
    }
    stopDemoFeed();
    demoHandler?.({ type: pause ? "paused" : "stopped" });
    demoHandler = undefined;
  },
  copy: (value: string) => demo ? navigator.clipboard.writeText(value) : invoke("copy_text", { value }),
  accent: (accent: Accent) => demo ? Promise.resolve() : invoke("set_accent", { accent }),
  wake: () => demo || !isTauri() ? Promise.resolve() : invoke("show_source_reminder"),
  opacity: (percent: number) => demo || !isTauri() ? Promise.resolve() : invoke("window_opacity", { percent }),
  frame: (width: number, height: number, anchor: Anchor) =>
    demo || !isTauri() ? Promise.resolve() : invoke("window_frame", { width, height, anchor }),
  hide: () => demo || !isTauri() ? Promise.resolve() : invoke("hide_window"),
  passthrough: (enabled: boolean) => demo ? Promise.resolve() : invoke("set_passthrough", { enabled }),
  actions: (handle: (action: string) => void) => demo || !isTauri()
    ? Promise.resolve(() => {}) : listen<string>("desktop-action", (event) => handle(event.payload)),
  shortcutSettings: () => demo ? Promise.resolve([...demoBindings]) : invoke<Binding[]>("shortcut_settings"),
  setShortcut: (action: string, keys: string) => demo
    ? Promise.resolve(demoBindings.map((binding) => binding.action === action
      ? { ...binding, keys, registered: Boolean(keys) } : binding))
    : invoke<Binding[]>("set_shortcut", { action, keys }),
  previewDictionary: (customer: string) => demo ? Promise.resolve<Preview | null>({
    file: "客户词表-Karachi-Agro.xlsx",
    version: "customer-karachi-agro-3",
    customer,
    added: 46,
    duplicates: 7,
    valid: 53,
    ambiguous: ["草铵膦 200g/L SL → Glufosinate 200 g/L SL（与草甘膦别名冲突）"],
    errors: ["第 12 行缺少 product_en"],
  }) : invoke<Preview | null>("preview_dictionary", { customer }),
  applyDictionary: (version: string) => invoke("apply_dictionary", { version }),
  save: (record: Call) => demo ? Promise.resolve().then(() => {
    demoRecords = [...demoRecords.filter((call) => call.id !== record.id), record];
  }) : invoke("save_call", { record }),
  search: (term: string) => demo
    ? Promise.resolve(demoRecords.filter((call) => JSON.stringify(call).toLowerCase().includes(term.toLowerCase()))
      .map((call) => ({ id: call.id, customer: call.customer, beganAt: call.beganAt,
        preview: call.lines[0]?.text ?? "", lineCount: call.lines.length })))
    : invoke<Summary[]>("search_calls", { term }),
  call: (id: string) => demo ? Promise.resolve(demoRecords.find((call) => call.id === id) ?? null)
    : invoke<Call | null>("get_call", { id }),
  clear: () => demo ? Promise.resolve().then(() => { demoRecords = []; }) : invoke("clear_calls"),
  export: (record: Call) => demo ? Promise.resolve(false) : invoke<boolean>("export_call", { record }),
};
