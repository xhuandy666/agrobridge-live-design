import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Accent, Call, Field } from "./inquiry";

export type CallSignal = "none" | "incoming" | "connected";
export type Device = { id: string; name: string; isDefault: boolean };
export type Settings = { supported: boolean; hasKey: boolean; model: string; team: boolean; detectSource: boolean };
export type StartOptions = { deviceId: string; cloudVad: boolean; accent: Accent; customer: string };
export type TranslationEvent =
  | { type: "ready"; model: string; atMs: number }
  | { type: "audio"; level: number; sentSamples: number }
  | { type: "requested"; sequence: number; atMs: number; vadStartMs: number | null; vadEndMs: number | null }
  | { type: "caption"; sequence: number; text: string; finalText: boolean; atMs: number }
  | { type: "pilotCaption"; sequence: number; revision: number; startSample: number; endSample: number;
      text: string; english: string; fields: Field[]; finalText: boolean; atMs: number }
  | { type: "gap"; sequence: number; atMs: number }
  | { type: "pilotGap"; sequence: number; firstSequence: number; startSample: number; endSample: number }
  | { type: "recovery"; queuedMs: number; switching: boolean }
  | { type: "restored"; model: string }
  | { type: "sourceStatus"; recovering: boolean }
  | { type: "usage"; input: number; output: number; cached: number; audioInput: number;
      textInput: number; cachedAudio: number; cachedText: number; audioOutput: number; textOutput: number }
  | { type: "queue"; pending: number; bufferedMs: number }
  | { type: "transportRtt"; millis: number }
  | { type: "vocabulary"; version: string; entries: number; characters: number; tokens: number }
  | { type: "error"; message: string; code: string }
  | { type: "stopping" | "stopped" | "paused" };

export type Preview = { file: string; version: string; customer: string; added: number; duplicates: number;
  valid: number; ambiguous: string[]; errors: string[] };
export type Summary = { id: string; customer: string; beganAt: string; preview: string; lineCount: number };
export type Binding = { action: string; keys: string; registered: boolean };
export type WindowMode = "default" | "capsule" | "captions" | "workbench";

export const demo = import.meta.env.DEV && !isTauri() && new URLSearchParams(location.search).has("demo");
const model = "gpt-realtime-2.1-mini";
const mockSettings = { supported: demo, hasKey: demo, model, team: false, detectSource: demo };
let demoTimers: number[] = [];
let demoHandler: ((event: TranslationEvent) => void) | undefined;
let demoRecords: Call[] = [];
function mockFields(product: string, value: string, evidence: string, correction = false): Field[] {
  return [{ product, kind: "quantity", value, raw: evidence, evidence, unit: "tonnes",
    uncertain: false, question: false, correction, conditional: false }];
}

export const desktop = {
  settings: () => isTauri() ? invoke<Settings>("settings") : Promise.resolve({ ...mockSettings }),
  devices: () => demo
    ? Promise.resolve([{ id: "whatsapp", name: "WhatsApp 模拟音源", isDefault: true }])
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
      demoTimers.push(window.setTimeout(() => handle(event), at));
    };
    send(350, { type: "ready", model, atMs: 350 });
    send(700, { type: "audio", level: 0.19, sentSamples: 1920 });
    const fixtures = [
      { text: "我们需要 15 吨氟虫腈。", english: "We need 15 tonnes of Fipronil.",
        fields: mockFields("Fipronil", "15", "15 tonnes of Fipronil") },
      { text: "抱歉，氟虫腈是 50 吨。", english: "Sorry, make that 50 tonnes of Fipronil.",
        fields: mockFields("Fipronil", "50", "50 tonnes of Fipronil", true) },
      { text: "草铵膦需要 8 吨。", english: "We need 8 tonnes of Glufosinate.",
        fields: mockFields("Glufosinate", "8", "8 tonnes of Glufosinate") },
    ];
    for (const [index, fixture] of fixtures.entries()) {
      const seq = index + 1;
      const at = 850 + index * 1050;
      const timing = { sequence: seq, revision: 1, startSample: index * 48000, endSample: seq * 48000 };
      send(at, { type: "requested", sequence: seq, atMs: at, vadStartMs: null, vadEndMs: null });
      send(at + 180, { type: "pilotCaption", ...timing, text: fixture.text.slice(0, 4),
        english: "", fields: [], finalText: false, atMs: at + 180 });
      send(at + 620, { type: "pilotCaption", ...timing, ...fixture, finalText: true, atMs: at + 620 });
    }
    send(4000, { type: "audio", level: 0, sentSamples: 144000 });
  },
  stop: async (pause = false) => {
    if (!demo) {
      await invoke("stop_translation", { pause });
      return;
    }
    demoTimers.forEach(clearTimeout);
    demoTimers = [];
    demoHandler?.({ type: pause ? "paused" : "stopped" });
    demoHandler = undefined;
  },
  copy: (value: string) => demo ? navigator.clipboard.writeText(value) : invoke("copy_text", { value }),
  accent: (accent: Accent) => demo ? Promise.resolve() : invoke("set_accent", { accent }),
  wake: () => demo || !isTauri() ? Promise.resolve() : invoke("show_source_reminder"),
  opacity: (percent: number) => demo || !isTauri() ? Promise.resolve() : invoke("window_opacity", { percent }),
  windowMode: (mode: WindowMode) => demo ? Promise.resolve() : invoke("window_mode", { mode }),
  passthrough: (enabled: boolean) => demo ? Promise.resolve() : invoke("set_passthrough", { enabled }),
  actions: (handle: (action: string) => void) => demo || !isTauri()
    ? Promise.resolve(() => {}) : listen<string>("desktop-action", (event) => handle(event.payload)),
  shortcutSettings: () => demo ? Promise.resolve([] as Binding[]) : invoke<Binding[]>("shortcut_settings"),
  setShortcut: (action: string, keys: string) => invoke<Binding[]>("set_shortcut", { action, keys }),
  previewDictionary: (customer: string) => demo ? Promise.resolve(null) : invoke<Preview | null>("preview_dictionary", { customer }),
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
