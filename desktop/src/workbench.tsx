import { useState, type FormEvent } from "react";
import { desktop, type Summary } from "./desktop";
import { draftConfirmation, entryId, fieldLabels, type Call, type Entry, type Line } from "./inquiry";

export function Workbench({ lines, entries, selected, select, check, saved, record, copy, report }:
  { lines: Line[]; entries: Entry[]; selected: number | null; select: (sequence: number | null) => void;
    check: (id: string) => void; saved: boolean; record: Call | null;
    copy: (text: string) => void; report: (message: string) => void }) {
  const [query, setQuery] = useState("");
  const [historyQuery, setHistoryQuery] = useState("");
  const [matches, setMatches] = useState<Summary[] | null>(null);
  const [reviewed, setReviewed] = useState<Call | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [working, setWorking] = useState(false);
  const groups = new Map<string, Entry[]>();
  for (const entry of reviewed?.inquiry ?? entries) {
    const label = entry.field.product || "品名待确认";
    groups.set(label, [...(groups.get(label) ?? []), entry]);
  }
  const visibleLines = (reviewed?.lines ?? lines).filter((line) => line.finalText
    && `${line.text} ${line.english}`.toLowerCase().includes(query.trim().toLowerCase()));

  async function task(action: () => Promise<void>) {
    setWorking(true);
    try { await action(); } catch (error) { report(String(error)); }
    finally { setWorking(false); }
  }

  function search(event?: FormEvent) {
    event?.preventDefault();
    return task(async () => setMatches(await desktop.search(historyQuery)));
  }

  return (
    <section className="workbench" aria-label="询盘工作台">
      <div className="workbench-header">
        <h2>询盘工作台</h2>
        {reviewed ? <button onClick={() => setReviewed(null)}>回到当前通话</button>
          : <button onClick={() => select(null)} disabled={selected === null}>回到最新</button>}
      </div>
      {reviewed && <p className="notice">{reviewed.customer || "未命名客户"} · {new Date(reviewed.beganAt).toLocaleString()}</p>}
      <div className="workbench-grid">
        <section aria-label="字幕历史">
          <label htmlFor="subtitle-search">查找字幕</label>
          <input id="subtitle-search" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="中文或英文关键词" />
          <div className="line-list">
            {!visibleLines.length && <p className="muted">没有匹配的字幕</p>}
            {visibleLines.map((line) => (
              <article key={line.sequence} id={`line-${line.sequence}`} className={selected === line.sequence ? "selected" : ""}>
                <button className="line-select" onClick={() => select(line.sequence)}>
                  <small>#{line.sequence} {line.startSample === null ? "" : `· ${(line.startSample / 24000).toFixed(1)} 秒`}</small>
                  <span>{line.text}</span>
                </button>
                {line.english && <p className="english">{line.english}</p>}
                {!line.gap && <button className="link-button" onClick={() => copy([line.text, line.english].filter(Boolean).join("\n"))}>复制片段</button>}
              </article>
            ))}
          </div>
        </section>
        <section aria-label="询盘字段">
          <h3>询盘字段</h3>
          {!groups.size && <p className="muted">已定稿的询盘字段会出现在这里。</p>}
          {Array.from(groups, ([product, fields]) => (
            <div className="product" key={product}>
              <h4>{product}</h4>
              {fields.map((entry) => {
                const { field } = entry;
                return <div className="field" key={entryId(entry)}>
                  <div><strong>{fieldLabels[field.kind]}</strong> {field.value}{field.unit ? ` ${field.unit}` : ""}</div>
                  <div className="field-actions">
                    <span className={entry.status === "待确认" ? "attention" : "muted"}>{entry.status}</span>
                    <button className="link-button" onClick={() => {
                      setQuery("");
                      select(entry.sequence);
                      requestAnimationFrame(() => document.getElementById(`line-${entry.sequence}`)?.scrollIntoView({ block: "nearest" }));
                    }}>来源 #{entry.sequence}</button>
                    {!reviewed && <button className="link-button" onClick={() => check(entryId(entry))}>
                      {entry.status === "业务员已核对" ? "撤销核对" : "标为已核对"}
                    </button>}
                  </div>
                </div>;
              })}
            </div>
          ))}
          {groups.size > 0 && <div className="draft">
            <label htmlFor="draft">英文确认草稿</label>
            <textarea id="draft" rows={4} readOnly value={draftConfirmation(reviewed?.inquiry ?? entries)} />
            <button className="quiet" onClick={() => copy(draftConfirmation(reviewed?.inquiry ?? entries))}>复制英文草稿</button>
          </div>}
        </section>
      </div>
      <div className="record-actions">
        {!reviewed && <button disabled={!record || working || saved}
          onClick={() => record && task(async () => { await desktop.save(record); report("纪要已加密保存。"); })}>保存纪要</button>}
        <button disabled={!(reviewed ?? record) || working} onClick={() => task(async () => {
          const value = reviewed ?? record;
          if (value && await desktop.export(value)) report("Excel 台账已导出。");
        })}>导出 Excel</button>
        {confirmClear
          ? <><button className="end" disabled={working} onClick={() => task(async () => {
              await desktop.clear(); setMatches([]); setReviewed(null); setConfirmClear(false); report("历史纪要已清除。");
            })}>确认清除全部纪要</button><button onClick={() => setConfirmClear(false)}>取消</button></>
          : <button className="link-button" onClick={() => setConfirmClear(true)}>清除历史纪要</button>}
      </div>
      <form className="history-search" onSubmit={search}>
        <label htmlFor="history-search">查找已保存通话</label>
        <input id="history-search" value={historyQuery} onChange={(event) => setHistoryQuery(event.target.value)}
          placeholder="客户、字幕或询盘内容" />
        <button type="submit" disabled={working}>搜索纪要</button>
      </form>
      {matches && <div className="line-list history-list">
        {!matches.length && <p className="muted">没有匹配的纪要</p>}
        {matches.map((call) => <button key={call.id} className="line-select history-result" onClick={() => task(async () => {
          const record = await desktop.call(call.id);
          if (record) { setReviewed(record); setQuery(""); }
        })}>
          <strong>{call.customer || "未命名客户"} · {new Date(call.beganAt).toLocaleString()} · {call.lineCount} 句</strong>
          <span>{call.preview}</span>
        </button>)}
      </div>}
    </section>
  );
}
