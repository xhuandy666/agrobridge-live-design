import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { desktop, type Summary } from "./desktop";
import { assembleInquiry, copyableLine, draftConfirmation, entryId, fieldLabels, isFactual, type Call, type Entry, type Field, type Line } from "./inquiry";
import { StreamText } from "./caption";
import { Icon, Segmented, useFlash } from "./ui";
import { reducedMotion } from "./motion";

const tradeKinds = new Set<string>(["tradeTerm", "port", "document"]);
const correctable = new Set<string>(["quantity", "price", "concentration", "formulation"]);
const order = Object.keys(fieldLabels) as Field["kind"][];
const tabs = [
  { value: "live", label: "字幕" },
  { value: "history", label: "已保存" },
] as const;

export const clock = (seconds: number) =>
  `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

function time(iso: string) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function when(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const day = date.toDateString() === new Date().toDateString()
    ? "今天"
    : date.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
  return `${day} ${time(iso)}`;
}

const fieldText = (field: Field) => [field.value, field.unit].filter(Boolean).join(" ") || "待确认";

const groupLabel = (field: Field) =>
  field.product || (tradeKinds.has(field.kind) ? "贸易与单证" : "品名待确认");

/** 更正项的前一个取值：用于在速记板里划掉旧值。 */
function priorValue(lines: Line[], entry: Entry) {
  const { field } = entry;
  if (!field.correction || !isFactual(field) || !correctable.has(field.kind)) return null;
  const product = field.product.trim().toLowerCase();
  const at = lines.findIndex((line) => line.sequence === entry.sequence);
  for (let index = at - 1; index >= 0; index--) {
    const line = lines[index];
    if (!line.finalText || line.gap) continue;
    for (const candidate of line.fields) {
      const same = candidate.kind === field.kind && candidate.product.trim().toLowerCase() === product;
      if (same && isFactual(candidate) && !candidate.correction && candidate.value) return fieldText(candidate);
    }
  }
  return null;
}

const StreamLine = memo(function StreamLine({ line, selected, copied, onSelect, onCopy }: {
  line: Line;
  selected: boolean;
  copied: boolean;
  onSelect: (sequence: number) => void;
  onCopy: (line: Line) => void;
}) {
  return (
    <div className={selected ? "line selected" : "line"} id={`line-${line.sequence}`}>
      <button className="line-main" aria-pressed={selected} onClick={() => onSelect(line.sequence)}>
        <span className="seq">
          <b>#{line.sequence}</b>
          {line.startSample !== null && <small>{clock(line.startSample / 24000)}</small>}
        </span>
        <span className="line-text">
          <span className="zh"><StreamText line={line} /></span>
          {line.english && <span className="en">{line.english}</span>}
        </span>
      </button>
      {!line.gap && (
        <button className="icon-btn line-copy" aria-label={`复制第 ${line.sequence} 句`} onClick={() => onCopy(line)}>
          <Icon name={copied ? "check" : "copy"} />
        </button>
      )}
    </div>
  );
});

function FieldRow({ entry, prior, readOnly, onJump, onCheck }: {
  entry: Entry;
  prior: string | null;
  readOnly: boolean;
  onJump: (sequence: number) => void;
  onCheck: (id: string) => void;
}) {
  const { field, status } = entry;
  const checked = status === "业务员已核对";
  return (
    <div className="field-row" data-status={status}>
      <button className="field-main" onClick={() => onJump(entry.sequence)}>
        <span className="fk">{fieldLabels[field.kind]}</span>
        <span className="fv">
          {prior && <span className="old">{prior}</span>}
          <span className={status === "待确认" ? "pending" : undefined}>
            {fieldText(field)}{field.question || field.conditional ? "？" : ""}
          </span>
        </span>
        <span className="src">#{entry.sequence}{field.correction ? " · 更正" : ""}
          {field.polarity === "negative" ? " · 否定" : field.polarity === "ambiguous" ? " · 语义待确认" : ""}
          {!field.source && " · 旧记录"}
        </span>
      </button>
      {!readOnly && (
        <button
          className="icon-btn field-check"
          aria-pressed={checked}
          aria-label={checked ? "撤销核对" : "标为已核对"}
          onClick={() => onCheck(entryId(entry))}
        >
          <Icon name="check" />
        </button>
      )}
    </div>
  );
}

export const Workbench = memo(function Workbench({ lines, entries, selected, select, check, saved, record, call, seconds, copy, report, onClose }: {
  lines: Line[];
  entries: Entry[];
  selected: number | null;
  select: (sequence: number | null) => void;
  check: (id: string) => void;
  saved: boolean;
  record: Call | null;
  call: { customer: string; beganAt: string } | null;
  seconds: number;
  copy: (text: string) => Promise<void>;
  report: (message: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<"live" | "history">("live");
  const [historyQuery, setHistoryQuery] = useState("");
  const [matches, setMatches] = useState<Summary[] | null>(null);
  const [reviewed, setReviewed] = useState<Call | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [working, setWorking] = useState(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [copiedLine, setCopiedLine] = useState<number | null>(null);
  const [draftCopied, flashDraft] = useFlash();
  const stream = useRef<HTMLDivElement>(null);
  const copyTimer = useRef(0);

  const shownLines = reviewed?.lines ?? lines;
  const shownEntries = useMemo(() => {
    if (!reviewed) return entries;
    if (!reviewed.lines.some((line) => line.fields.length)) return reviewed.inquiry;
    const checked = reviewed.inquiry.filter((entry) => entry.status === "业务员已核对").map(entryId);
    return assembleInquiry(reviewed.lines, new Set(checked));
  }, [reviewed, entries]);
  const visibleLines = useMemo(
    () => shownLines.filter((line) => line.finalText
      && `${line.text} ${line.english}`.toLowerCase().includes(query.trim().toLowerCase())),
    [shownLines, query],
  );

  const groups = useMemo(() => {
    const byLabel = new Map<string, Entry[]>();
    for (const entry of shownEntries) {
      const label = groupLabel(entry.field);
      byLabel.set(label, [...(byLabel.get(label) ?? []), entry]);
    }
    return [...byLabel].map(([label, fields]) => {
      const sorted = [...fields].sort((a, b) =>
        order.indexOf(a.field.kind) - order.indexOf(b.field.kind) || a.sequence - b.sequence);
      const product = sorted.find((entry) =>
        entry.field.kind === "product" && entry.field.value.toLowerCase() === label.toLowerCase());
      return {
        label,
        pending: product?.status === "待确认",
        fields: product && sorted.length > 1 && product.status !== "待确认" ? sorted.filter((entry) => entry !== product) : sorted,
      };
    });
  }, [shownEntries]);

  const pendingCount = shownEntries.filter((entry) => entry.status === "待确认").length;
  const incomplete = shownLines.filter((line) => line.inquiryStatus && line.inquiryStatus !== "completed").length;
  const draft = useMemo(() => (shownEntries.length ? draftConfirmation(shownEntries, shownLines) : ""), [shownEntries, shownLines]);

  const follow = !scrolledUp && selected === null;
  useLayoutEffect(() => {
    const el = stream.current;
    if (!el) return;
    const pin = () => {
      if (follow && tab === "live") el.scrollTop = el.scrollHeight;
    };
    pin();
    const observer = new ResizeObserver(pin);
    observer.observe(el);
    return () => observer.disconnect();
  }, [visibleLines.length, follow, tab]);

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  async function task(action: () => Promise<void>) {
    if (working) return;
    setWorking(true);
    try {
      await action();
    } catch (error) {
      report(String(error));
    } finally {
      setWorking(false);
    }
  }

  function search(event?: FormEvent) {
    event?.preventDefault();
    return task(async () => setMatches(await desktop.search(historyQuery)));
  }

  const onSelect = useCallback((sequence: number) => select(sequence), [select]);

  const onCopy = useCallback((line: Line) => {
    void copy(copyableLine(line));
    window.clearTimeout(copyTimer.current);
    setCopiedLine(line.sequence);
    copyTimer.current = window.setTimeout(() => setCopiedLine(null), 1200);
  }, [copy]);

  const toLatest = useCallback(() => {
    select(null);
    const el = stream.current;
    el?.scrollTo({ top: el.scrollHeight, behavior: reducedMotion() ? "auto" : "smooth" });
  }, [select]);

  const jump = useCallback((sequence: number) => {
    setQuery("");
    setTab("live");
    select(sequence);
    requestAnimationFrame(() => {
      const el = document.getElementById(`line-${sequence}`);
      el?.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" });
      if (!reducedMotion()) {
        el?.animate(
          [{ background: "color-mix(in srgb, var(--green) 34%, transparent)" }, { background: "var(--fill-2)" }],
          { duration: 700, easing: "ease-out" },
        );
      }
    });
  }, [select]);

  const meta = reviewed
    ? `${reviewed.customer || "未命名客户"} · ${when(reviewed.beganAt)}${reviewed.endedAt ? `–${time(reviewed.endedAt)}` : ""} · ${reviewed.lines.length} 句`
    : call
      ? `${call.customer || "未命名客户"} · ${when(call.beganAt)} · ${lines.filter((line) => line.finalText).length} 句 · 通话 ${clock(seconds)}`
      : "尚未开始通话";

  return (
    <section className="workbench" aria-label="询盘工作台">
      <div className="wb-head">
        <h2>询盘工作台</h2>
        <span className="meta">{meta}</span>
        <span className="spacer" />
        {reviewed
          ? <button className="tool" onClick={() => setReviewed(null)}>回到当前通话</button>
          : <button className="tool" onClick={toLatest} disabled={selected === null && !scrolledUp}>回到最新</button>}
        <button className="tool" onClick={onClose}>收起工作台</button>
      </div>

      <div className="wb-body">
        <section className="pane" aria-label={tab === "live" ? "字幕历史" : "已保存通话"}>
          <div className="pane-head">
            {tab === "live" ? (
              <>
                <label className="search">
                  <Icon name="search" />
                  <input
                    type="search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="查找字幕（中文或英文）"
                    aria-label="查找字幕"
                  />
                </label>
              </>
            ) : (
              <form className="search" onSubmit={search}>
                <Icon name="search" />
                <input
                  value={historyQuery}
                  onChange={(event) => setHistoryQuery(event.target.value)}
                  placeholder="客户、字幕或询盘内容"
                  aria-label="查找已保存通话"
                />
                <button className="btn small" type="submit" disabled={working}>搜索</button>
              </form>
            )}
            <Segmented label="字幕或已保存通话" value={tab} options={tabs} onChange={setTab} />
          </div>

          {tab === "live" ? (
            <>
              <div
                className="stream"
                ref={stream}
                onScroll={(event) => {
                  const el = event.currentTarget;
                  setScrolledUp(el.scrollHeight - el.scrollTop - el.clientHeight > 24);
                }}
              >
                {!visibleLines.length && (
                  <p className="muted pad">{query.trim() ? "没有匹配的字幕" : "开始翻译后，已定稿的字幕会出现在这里。"}</p>
                )}
                {visibleLines.map((line) => (
                  <StreamLine
                    key={line.sequence}
                    line={line}
                    selected={selected === line.sequence}
                    copied={copiedLine === line.sequence}
                    onSelect={onSelect}
                    onCopy={onCopy}
                  />
                ))}
              </div>
              {scrolledUp && <button className="to-latest" onClick={toLatest}><Icon name="chevron" />回到最新</button>}
            </>
          ) : (
            <div className="stream">
              {matches === null && <p className="muted pad">输入关键词，搜索加密保存的通话纪要。</p>}
              {matches && !matches.length && <p className="muted pad">没有匹配的纪要</p>}
              {matches?.map((item) => (
                <button
                  key={item.id}
                  className="history-item"
                  onClick={() => task(async () => {
                    const found = await desktop.call(item.id);
                    if (found) {
                      setReviewed(found);
                      setQuery("");
                      setTab("live");
                      select(null);
                    }
                  })}
                >
                  <strong>{item.customer || "未命名客户"}</strong>
                  <span className="muted">{when(item.beganAt)} · {item.lineCount} 句</span>
                  <span className="history-preview">{item.preview}</span>
                </button>
              ))}
            </div>
          )}
        </section>

        <section className="pane" aria-label="询盘速记板">
          <div className="pane-head">
            <h3>询盘速记板</h3>
            {pendingCount > 0 && <span className="chip warn">{pendingCount} 项待确认</span>}
            <span className="spacer" />
            <span className="chip">{groups.length} 组</span>
          </div>
          <div className="pins">
            {incomplete > 0 && <p className="muted pad">{incomplete} 段询盘核对未完成，请回看通话。</p>}
            {!groups.length && <p className="muted pad">已定稿的询盘字段会出现在这里。</p>}
            {groups.map((group) => (
              <div className="pin" key={group.label}>
                <div className="pin-head">
                  <span className="pin-title">{group.label}</span>
                  <span className="pin-sub">
                    {group.fields.length} 项{group.pending ? " · 品名待确认" : ""}
                  </span>
                </div>
                {group.fields.map((entry) => (
                  <FieldRow
                    key={entryId(entry)}
                    entry={entry}
                    prior={priorValue(shownLines, entry)}
                    readOnly={Boolean(reviewed)}
                    onJump={jump}
                    onCheck={check}
                  />
                ))}
              </div>
            ))}
          </div>
          {draft && (
            <div className="draft">
              <div className="draft-head">
                英文确认草稿
                <span className="muted">{draft.split("\n").length} 条 · 复制后粘贴到 WhatsApp</span>
              </div>
              <textarea readOnly value={draft} aria-label="英文确认草稿" />
            </div>
          )}
        </section>
      </div>

      <div className="wb-foot">
        <button
          className="btn primary compact"
          disabled={!draft}
          onClick={() => {
            void copy(draft);
            flashDraft();
          }}
        >
          <Icon name={draftCopied ? "check" : "copy"} />
          {draftCopied ? "已复制" : "复制英文草稿"}
        </button>
        <button
          className="btn compact"
          disabled={!(reviewed ?? record) || working}
          onClick={() => task(async () => {
            const value = reviewed ?? record;
            if (value && await desktop.export(value)) report("Excel 台账已导出。");
          })}
        >
          导出 Excel
        </button>
        {!reviewed && (
          <button
            className="btn compact"
            disabled={!record || working || saved}
            onClick={() => record && task(async () => {
              await desktop.save(record);
              report("纪要已加密保存。");
            })}
          >
            {saved ? "纪要已保存" : "保存纪要"}
          </button>
        )}
        <span className="spacer" />
        {confirmClear ? (
          <>
            <button
              className="btn compact stop"
              disabled={working}
              onClick={() => task(async () => {
                await desktop.clear();
                setMatches([]);
                setReviewed(null);
                setConfirmClear(false);
                report("历史纪要已清除。");
              })}
            >
              确认清除全部纪要
            </button>
            <button className="btn compact" onClick={() => setConfirmClear(false)}>取消</button>
          </>
        ) : (
          <button className="tool danger" onClick={() => setConfirmClear(true)}>清除历史纪要…</button>
        )}
      </div>
    </section>
  );
});
