import { useMemo, useRef, type CSSProperties, type RefObject } from "react";
import { subtitleReview, type Field, type Line } from "./inquiry";

const kindGroup: Record<Field["kind"], "product" | "qty" | "trade"> = {
  product: "product",
  ingredient: "product",
  concentration: "product",
  formulation: "product",
  quantity: "qty",
  packaging: "qty",
  price: "qty",
  tradeTerm: "trade",
  port: "trade",
  document: "trade",
  sampleRequest: "trade",
};

type Run = { kind: "product" | "qty" | "trade" | null; text: string; at: number };

/** 把一行拆成"逐字 + 实体胶囊"：胶囊文本必须与字幕逐字一致（pilot 保证 display 是字幕子串）。 */
function runs(text: string, fields: Field[]): Run[] {
  const ranges: { start: number; end: number; kind: Run["kind"] }[] = [];
  for (const field of fields) {
    const needle = field.display?.trim();
    if (!needle) continue;
    for (let from = text.indexOf(needle); from >= 0; from = text.indexOf(needle, from + needle.length)) {
      const end = from + needle.length;
      if (!ranges.some((range) => from < range.end && end > range.start)) ranges.push({ start: from, end, kind: kindGroup[field.kind] });
    }
  }
  ranges.sort((a, b) => a.start - b.start);

  const out: Run[] = [];
  let cursor = 0;
  const push = (kind: Run["kind"], value: string, at: number) => {
    if (kind) out.push({ kind, text: value, at });
    else Array.from(value).forEach((char, offset) => out.push({ kind: null, text: char, at: at + offset }));
  };
  for (const range of ranges) {
    if (range.start > cursor) push(null, text.slice(cursor, range.start), cursor);
    push(range.kind, text.slice(range.start, range.end), range.start);
    cursor = range.end;
  }
  if (cursor < text.length) push(null, text.slice(cursor), cursor);
  return out;
}

/** 字幕正文：逐字淡入，实体以胶囊出现；延迟量按字符位置固定，重复渲染不会重播。 */
export function StreamText({ line, animate = true }: { line: Line; animate?: boolean }) {
  const identity = `${line.sequence}:${line.revision}`;
  const seen = useRef(new Map<string, number>());
  const delays = useRef(new Map<string, number>());
  const capsuleDelays = useRef(new Map<string, number>());
  const cells = useMemo(() => runs(line.text, line.fields), [line.text, line.fields]);
  const review = subtitleReview(line);
  let capsule = 0;

  return (
    <>
      {review && <span className="caption-review">［{review}］</span>}
      {cells.map((cell) => {
        const key = `${identity}:${cell.at}`;
        const first = seen.current.get(key) ?? 0;
        seen.current.set(key, first + 1);
        if (!delays.current.has(key)) delays.current.set(key, Math.min(first, 14) * 18);
        if (cell.kind) {
          const order = `${identity}:e${capsule++}`;
          if (!capsuleDelays.current.has(order)) capsuleDelays.current.set(order, Math.min(capsule, 12) * 45);
          return (
            <span
              className="ent"
              data-kind={cell.kind}
              key={key}
              style={{ "--d": `${animate ? capsuleDelays.current.get(order) : 0}ms` } as CSSProperties}
            >
              {cell.text}
            </span>
          );
        }
        return (
          <span
            className={animate ? "ch in" : "ch"}
            key={key}
            style={animate ? { animationDelay: `${delays.current.get(key)}ms` } : undefined}
          >
            {cell.text}
          </span>
        );
      })}
    </>
  );
}

export function Caption({ lines, shown, size, english, placeholder, innerRef }: {
  lines: Line[];
  shown: number | null;
  size: "small" | "normal" | "large";
  english: boolean;
  placeholder: string;
  innerRef: RefObject<HTMLDivElement | null>;
}) {
  const ready = lines.filter((line) => line.text);
  const index = shown === null ? ready.length - 1 : ready.findIndex((line) => line.sequence === shown);
  const current = ready[index];
  const previous = ready[index - 1];
  return (
    <div className="caption" data-size={size} data-english={english} data-tauri-drag-region="deep">
      <div className="caption-inner" ref={innerRef}>
        <p className="prev" key={previous ? `p${previous.sequence}` : "p-none"}>
          {previous && <StreamText line={previous} />}
        </p>
        {current ? (
          <p className="curr" key={`c${current.sequence}`}>
            <StreamText line={current} />
            {!current.finalText && <i className="caret" />}
          </p>
        ) : (
          <p className="curr placeholder">{placeholder}</p>
        )}
        <p className={english && current?.english ? "en show" : "en"} key={`e${current?.sequence ?? "none"}`}>
          <span className="en-tag">EN</span>
          <span>{current?.english}</span>
        </p>
      </div>
    </div>
  );
}
