// Injected only into the disposable WebKit fixture by client.mjs.
(() => {
  const report = (value) => window.webkit.messageHandlers.report.postMessage(value);
  window.addEventListener("error", (event) => report({ error: event.message || "frontend load failure" }));
  window.addEventListener("unhandledrejection", (event) => report({ error: String(event.reason) }));
  const { events, targets, historySize } = window.replayFixture;
  const callbacks = new Map();
  let channel = null;
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    transformCallback(handler) {
      const id = callbacks.size + 1;
      callbacks.set(id, handler);
      return id;
    },
    unregisterCallback(id) { callbacks.delete(id); },
    async invoke(command, args) {
      switch (command) {
        case "settings": return { supported: true, hasKey: true, model: events[0].model, team: false, detectSource: false };
        case "playback_devices": return [{ id: "whatsapp", name: "Harness", isDefault: true }];
        case "start_translation":
          channel = callbacks.get(args.events.id);
          setTimeout(preload, 250);
          return;
        case "shortcut_settings": return [];
        case "plugin:event|listen": return 1;
        case "window_frame":
        case "window_opacity": return;
        default: throw new Error("Unexpected native command: " + command);
      }
    },
  };
  function ready() {
    const button = [...document.querySelectorAll("button")].find((element) =>
      !element.disabled && element.textContent.includes("开始翻译") && element.getBoundingClientRect().width > 0);
    if (!button) return setTimeout(ready, 50);
    button.click();
    setTimeout(() => { if (!channel) report({ error: "The application did not start playback" }); }, 4000);
  }

  function visible(element) {
    const style = getComputedStyle(element);
    const blur = /blur\(([\d.]+)px/.exec(style.filter);
    return style.display !== "none" && style.visibility === "visible"
      && Number(style.opacity) >= 0.90 && (!blur || Number(blur[1]) <= 0.5);
  }

  let wireIndex = 0;
  function send(message) {
    channel({ index: wireIndex++, message });
  }
  function preload() {
    if (!historySize) return play();
    send(events[0]);
    // Preload completed lines, including an evidenced item every fifth turn.
    // No fast-forwarded event contributes to the displayed latency.
    for (let sequence = 1; sequence <= historySize; sequence++) {
      const span = { sequence, revision: 1, startSample: (sequence - 1) * 96000, endSample: sequence * 96000 };
      const code = "TEST-" + sequence;
      send({ type: "pilotCaption", ...span, text: "编号为 " + code, finalText: true, atMs: 0 });
      if (sequence % 5 !== 0) continue;
      send({ type: "sourceTranscript", ...span, text: code, atMs: 0 });
      const field = { kind: "product", raw: code, product: code, value: code, unit: "", evidence: code,
        uncertain: false, conditional: false, question: false, correction: false, polarity: "affirmative",
        source: { ...span, startByte: 0, endByte: code.length } };
      send({ type: "inquiryFields", ...span, status: "completed", fields: [field], atMs: 0 });
    }
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(play, 500)));
  }
  function offset(event) {
    if (!historySize || event.sequence == null) return event;
    const updated = { ...event, sequence: event.sequence + historySize };
    if (event.firstSequence != null) updated.firstSequence += historySize;
    if (event.startSample != null) {
      updated.startSample += historySize * 96000;
      updated.endSample += historySize * 96000;
    }
    if (event.fields) updated.fields = event.fields.map((field) =>
      field.source ? { ...field, source: offset(field.source) } : field);
    return updated;
  }
  function play() {
    const zero = performance.now();
    const observed = new Map();
    const frameIntervals = [];
    const deliveryLag = [];
    let current = null;
    let lastFrame = 0;
    let lastElement = null;
    let peakNodes = 0;
    let hiddenFrames = 0;
    let index = historySize ? 1 : 0;
    function deliver() {
      const elapsed = performance.now() - zero;
      while (index < events.length && events[index].atMs <= elapsed) {
        const message = events[index];
        deliveryLag.push(elapsed - message.atMs);
        if (message.type === "pilotCaption" || message.type === "caption") {
          const key = message.sequence + "/" + (message.revision ?? 1);
          if (current?.key !== key) {
            current = { key, previousElement: document.querySelector(".caption .curr"), delivered: elapsed };
            if (targets[key]) observed.set(key, current);
          }
          current.text = message.text;
          current.final = message.finalText;
        }
        send(offset(message));
        index++;
      }
      if (index < events.length) setTimeout(deliver, Math.max(0, events[index].atMs - elapsed));
    }
    function measure() {
      const elapsed = performance.now() - zero;
      if (lastFrame) frameIntervals.push(elapsed - lastFrame);
      lastFrame = elapsed;
      if (document.hidden) hiddenFrames++;
      const line = document.querySelector('.win[data-form="live"] .caption .curr:not(.placeholder)');
      const target = targets[current?.key];
      let visibleLine = null;
      if (line && target && line !== current.previousElement) {
        const rect = line.getBoundingClientRect();
        const inView = !document.hidden && rect.width && rect.height && rect.top < innerHeight
          && rect.bottom > 0 && rect.left < innerWidth && rect.right > 0;
        if (inView && visible(line) && visible(line.parentElement) && visible(line.closest(".caption"))) {
          visibleLine = line;
          let text = "";
          let count = 0;
          for (const child of line.childNodes) {
            if (child.nodeType === Node.ELEMENT_NODE) {
              if (child.matches(".caret,.caption-review")) continue;
              if (!visible(child)) break;
            }
            text += child.textContent;
            count++;
          }
          peakNodes = Math.max(peakNodes, count);
          const readable = text.normalize("NFKC").replaceAll("[听不清]", "").replace(/[\p{P}\p{Z}\p{S}\s]/gu, "");
          // Require two consecutive animation frames. This bounds the rendering
          // opportunity and does not claim to measure physical pixel scanout.
          if (readable.startsWith(target.prefix) && (!target.short || current.final) && /\p{Script=Han}/u.test(readable)) {
            if (lastElement === line && current.readableCandidate) current.readableAt ??= elapsed;
            current.readableCandidate = true;
          } else current.readableCandidate = false;
          if (text === target.text && current.final) {
            if (lastElement === line && current.finalCandidate) current.finalAt ??= elapsed;
            current.finalCandidate = true;
          } else current.finalCandidate = false;
        }
      }
      lastElement = visibleLine;
      if (elapsed < events.at(-1).atMs + 1000) requestAnimationFrame(measure);
      else {
        const rows = Object.keys(targets).map((key) => {
          const row = observed.get(key);
          return { key, readableAt: row?.readableAt ?? null, finalAt: row?.finalAt ?? null, delivered: row?.delivered ?? null };
        });
        report({ rows, peakNodes, hiddenFrames, frameIntervals, deliveryLag, userAgent: navigator.userAgent,
          reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches });
      }
    }
    deliver();
    requestAnimationFrame(measure);
  }
  document.addEventListener("DOMContentLoaded", ready, { once: true });
})();
