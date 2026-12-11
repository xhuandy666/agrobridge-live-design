import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { project, reducedMotion, rubberband, springTo } from "./motion";

const icons = {
  settings: (
    <>
      <path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h9M17 17h3" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="12" r="2" />
      <circle cx="15" cy="17" r="2" />
    </>
  ),
  more: (
    <>
      <circle cx="5.5" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="12" r="1.3" fill="currentColor" stroke="none" />
    </>
  ),
  chevron: <path d="M6 9l6 6 6-6" />,
  up: <path d="M6 15l6-6 6 6" />,
  refresh: <path d="M20 12a8 8 0 1 1-2.6-5.9M20 4v4.5h-4.5" />,
  pause: <path d="M9 5v14M15 5v14" />,
  play: <path d="M8 5.5v13l10.5-6.5z" />,
  cursor: <path d="M5 4l6.5 6.5-3.2.6 2 4.2-1.7.8-2-4.2L4 14z" />,
  workbench: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
      <path d="M13 4.5v15" />
    </>
  ),
  copy: (
    <>
      <rect x="8" y="8" width="11" height="11" rx="2.5" />
      <path d="M16 8V6.5A2.5 2.5 0 0 0 13.5 4h-7A2.5 2.5 0 0 0 4 6.5v7A2.5 2.5 0 0 0 6.5 16H8" />
    </>
  ),
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  lock: (
    <>
      <rect x="5" y="10.5" width="14" height="9.5" rx="2.5" />
      <path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="M16 16l4.5 4.5" />
    </>
  ),
  pill: <rect x="3" y="9" width="18" height="6" rx="3" />,
  hide: (
    <>
      <path d="M4 4l16 16" />
      <path d="M9.9 5.7A9.6 9.6 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-2.7 3.4M6.3 6.6A16 16 0 0 0 2.5 12s3.5 6.5 9.5 6.5c1.2 0 2.4-.3 3.4-.7M10 10a3 3 0 0 0 4 4" />
    </>
  ),
  alert: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5v5.5M12 16.3v.2" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5.5M12 7.8v.2" />
    </>
  ),
  close: <path d="M6 6l12 12M18 6L6 18" />,
  history: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
} as const;

export type IconName = keyof typeof icons;

export function Icon({ name }: { name: IconName }) {
  return (
    <svg className="ic" viewBox="0 0 24 24" aria-hidden="true">
      {icons[name]}
    </svg>
  );
}

/** 短暂点亮一个"已复制"之类的确认态。 */
export function useFlash(ms = 1200): [boolean, () => void] {
  const [on, setOn] = useState(false);
  const timer = useRef(0);
  const flash = useCallback(() => {
    window.clearTimeout(timer.current);
    setOn(true);
    timer.current = window.setTimeout(() => setOn(false), ms);
  }, [ms]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return [on, flash];
}

export function Segmented<T extends string>({ value, options, onChange, label }: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  label: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [thumb, setThumb] = useState<{ left: number; width: number }>();

  useLayoutEffect(() => {
    const root = ref.current;
    const active = root?.querySelector<HTMLElement>(`[data-value="${value}"]`);
    if (!root || !active) return;
    const measure = () => setThumb({ left: active.offsetLeft, width: active.offsetWidth });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [value, options]);

  return (
    <div className="seg" role="group" aria-label={label} ref={ref}>
      {thumb && <i className="thumb" style={{ left: thumb.left, width: thumb.width }} />}
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          data-value={option.value}
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function Switch({ checked, onChange, label }: { checked: boolean; onChange: (checked: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      className="switch"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
    />
  );
}

/** 1:1 跟手的滑块：按住即响应，边界处橡皮筋阻尼，方向键可调。 */
export function Slider({ value, min, max, onChange, label }: {
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
  label: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const width = () => ref.current?.offsetWidth || 1;
  const ratio = Math.min(1, Math.max(0, (value - min) / (max - min)));

  const place = (raw: number) => {
    const next = Math.round(min + Math.min(1, Math.max(0, raw / width())) * (max - min));
    if (next !== value) onChange(next);
  };

  const down = (event: ReactPointerEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    el.setPointerCapture(event.pointerId);
    el.dataset.dragging = "true";
    place(event.clientX - el.getBoundingClientRect().left);
  };

  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.dataset.dragging !== "true") return;
    place(event.clientX - event.currentTarget.getBoundingClientRect().left);
  };

  const up = (event: ReactPointerEvent<HTMLDivElement>) => {
    delete event.currentTarget.dataset.dragging;
  };

  const key = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 10 : 1;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") onChange(Math.max(min, value - step));
    else if (event.key === "ArrowRight" || event.key === "ArrowUp") onChange(Math.min(max, value + step));
    else if (event.key === "Home") onChange(min);
    else if (event.key === "End") onChange(max);
    else return;
    event.preventDefault();
  };

  return (
    <div
      className="slider"
      ref={ref}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      data-tauri-drag-region="false"
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onKeyDown={key}
    >
      <i className="track" />
      <i className="fill" style={{ width: `${ratio * 100}%` }} />
      <i className="knob" style={{ left: `${ratio * 100}%` }} />
    </div>
  );
}

export function StatusPill({ phase, text, latency, expanded, onClick, label, pop }: {
  phase: string;
  text: string;
  latency?: number | null;
  expanded?: boolean;
  onClick?: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  label?: string;
  pop?: string;
}) {
  const inner = (
    <>
      <i className="dot" />
      <span>{text}</span>
      {latency ? <span className="lat">{latency} ms</span> : null}
    </>
  );
  return onClick ? (
    <button type="button" className="status" data-phase={phase} data-pop={pop} aria-expanded={expanded} aria-label={label} onClick={onClick}>
      {inner}
    </button>
  ) : (
    <span className="status" data-phase={phase}>
      {inner}
    </span>
  );
}

/** 音量柱：输入电平经 rAF 平滑，避免逐事件抖动。 */
export function Wave({ level, active }: { level: number; active: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const target = useRef(0);
  target.current = active ? Math.min(1, Math.sqrt(level) * 2.6) : 0;

  useEffect(() => {
    const bars = ref.current ? (Array.from(ref.current.children) as HTMLElement[]) : [];
    const paint = (value: number, now: number) =>
      bars.forEach((bar, index) => {
        const wobble = 0.55 + 0.45 * Math.sin(now / 140 + index * 1.7);
        bar.style.setProperty("--v", Math.min(1, Math.max(0.08, value * wobble)).toFixed(3));
      });
    if (reducedMotion()) {
      paint(target.current, 300);
      return;
    }
    let current = 0;
    let last = performance.now();
    let frame = requestAnimationFrame(function tick(now) {
      current += (target.current - current) * Math.min(1, (now - last) / 90);
      last = now;
      paint(current, now);
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  return (
    <span className={active ? "wave" : "wave idle"} ref={ref} aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

export function Banner({ tone, text, action, onDismiss }: {
  tone: "error" | "hint" | "info";
  text: string;
  action?: { label: string; run: () => void };
  onDismiss?: () => void;
}) {
  return (
    <div className="banner" data-tone={tone} role={tone === "error" ? "alert" : "status"}>
      <Icon name={tone === "error" ? "alert" : "info"} />
      <span className="banner-text" title={text}>{text}</span>
      {action && (
        <button type="button" className="pop-action" onClick={action.run}>
          {action.label}
        </button>
      )}
      {onDismiss && (
        <button type="button" className="icon-btn" aria-label="关闭提示" onClick={onDismiss}>
          <Icon name="close" />
        </button>
      )}
    </div>
  );
}

/** 锚定在触发元素旁的气泡：从触发点放大进入，点外部或 Esc 关闭。 */
export function Popover({ open, anchor, onClose, minWidth, children }: {
  open: boolean;
  anchor: HTMLElement | null;
  onClose: () => void;
  minWidth?: number;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(open);
  const [box, setBox] = useState<{ left: number; top: number; origin: string }>();

  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), 170);
    return () => window.clearTimeout(timer);
  }, [open]);

  useLayoutEffect(() => {
    const el = ref.current;
    const win = el?.closest<HTMLElement>(".win");
    if (!mounted || !open || !el || !win || !anchor) return;
    const scale = win.getBoundingClientRect().width / win.offsetWidth || 1;
    const own = el.getBoundingClientRect();
    const at = anchor.getBoundingClientRect();
    const width = own.width / scale;
    const height = own.height / scale;
    const centerX = (at.left + at.width / 2 - win.getBoundingClientRect().left) / scale;
    const below = (at.bottom - win.getBoundingClientRect().top) / scale + 8;
    const above = (at.top - win.getBoundingClientRect().top) / scale - 8 - height;
    const left = Math.min(Math.max(8, centerX - width / 2), Math.max(8, win.offsetWidth - width - 8));
    const fits = below + height + 8 <= win.offsetHeight;
    const top = fits || above < 8 ? below : above;
    setBox({ left, top, origin: `${Math.round(centerX - left)}px ${top === below ? "0%" : "100%"}` });
  }, [mounted, open, anchor]);

  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!ref.current?.contains(target) && !anchor?.contains(target)) onClose();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", escape);
    };
  }, [open, anchor, onClose]);

  if (!mounted) return null;
  return (
    <div
      className={open ? "popover open" : "popover open out"}
      role="dialog"
      ref={ref}
      style={{ minWidth, left: box?.left, top: box?.top, transformOrigin: box?.origin, visibility: box ? undefined : "hidden" } as CSSProperties}
    >
      {children}
    </div>
  );
}

/** 可拖拽关闭的底部面板：按住即跟手，松手按动量投影决定收起或回弹。 */
export function Sheet({ open, onClose, title, maxHeight, onNatural, children }: {
  open: boolean;
  onClose: () => void;
  title: string;
  maxHeight: number;
  onNatural: (height: number) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const drag = useRef<{ grab: number; y: number; samples: [number, number][] } | null>(null);
  const release = useRef<(() => void) | null>(null);
  const [scrollable, setScrollable] = useState(false);

  const syncFade = () => {
    const el = body.current;
    if (el) setScrollable(el.scrollHeight - el.scrollTop - el.clientHeight > 4);
  };

  useLayoutEffect(() => {
    const el = ref.current;
    const content = el?.querySelector<HTMLElement>(".sheet-content");
    const grabber = el?.querySelector<HTMLElement>(".grabber");
    const head = el?.querySelector<HTMLElement>(".sheet-head");
    if (!open || !content || !grabber || !head) return;
    onNatural(grabber.offsetHeight + head.offsetHeight + content.offsetHeight);
    syncFade();
  });

  useEffect(() => () => release.current?.(), []);

  const down = (event: ReactPointerEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    if (!open || (event.target as HTMLElement).closest("input, textarea, button, .seg, .slider, .sheet-body")) return;
    release.current?.();
    const transform = getComputedStyle(el).transform;
    const y = transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m42;
    el.setPointerCapture(event.pointerId);
    el.style.transition = "none";
    el.style.transform = `translateY(${y}px)`;
    drag.current = { grab: event.clientY - y, y, samples: [[performance.now(), y]] };
  };

  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state) return;
    const raw = event.clientY - state.grab;
    state.y = raw < 0 ? -rubberband(-raw, 260) : raw;
    event.currentTarget.style.transform = `translateY(${state.y}px)`;
    state.samples = [...state.samples, [performance.now(), state.y] as [number, number]].slice(-6);
  };

  const up = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state) return;
    const el = event.currentTarget;
    const now = performance.now();
    const recent = state.samples.filter(([time]) => now - time < 120);
    const [first, last] = [recent[0], recent[recent.length - 1]];
    const velocity = recent.length > 1 ? ((last[1] - first[1]) / Math.max(1, last[0] - first[0])) * 1000 : 0;
    const from = state.y;
    const closed = el.offsetHeight + 20;
    const to = from + project(velocity) > closed / 2 ? closed : 0;
    drag.current = null;
    release.current = springTo(from, to, velocity, {
      zeta: 0.8,
      response: 0.4,
      onUpdate: (y) => {
        el.style.transform = `translateY(${y}px)`;
      },
      onDone: () => {
        release.current = null;
        el.style.transform = "";
        el.style.transition = "";
        if (to > 0) onClose();
      },
    });
  };

  return (
    <div
      className={`sheet${open ? " open" : ""}${scrollable ? " scrollable" : ""}`}
      style={{ maxHeight }}
      data-tauri-drag-region="false"
      ref={ref}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
    >
      <i className="grabber" />
      <div className="sheet-head">
        <h2>{title}</h2>
        <button type="button" className="icon-btn" aria-label="关闭设置" onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      <div className="sheet-body" ref={body} onScroll={syncFade}>
        <div className="sheet-content">{children}</div>
      </div>
    </div>
  );
}
