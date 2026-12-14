import { memo, type RefObject } from "react";
import { subtitleReview, type Field, type Line } from "./inquiry";
import { identifierHint } from "./review";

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

/** 按实际出现的词组高亮，保留原文。 */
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
  const push = (kind: Run["kind"], text: string, at: number) => out.push({ kind, text, at });
  for (const range of ranges) {
    if (range.start > cursor) push(null, text.slice(cursor, range.start), cursor);
    push(range.kind, text.slice(range.start, range.end), range.start);
    cursor = range.end;
  }
  if (cursor < text.length) push(null, text.slice(cursor), cursor);
  return out;
}

// Keep the live prefix legible from the first frame. Only highlighted
// ranges need elements. All other characters share a plain text node.
export const StreamText = memo(function StreamText({ line }: { line: Line }) {
  const review = subtitleReview(line);
  const code = review && identifierHint(line);
  const ranges = line.fields.length > 0 && !review ? runs(line.text, line.fields) : null;
  return (
    <>
      {review && <span className="caption-review">［{code ? `编号待核对 · 英文候选 ${code}` : review}］</span>}
      {ranges ? ranges.map((part) => part.kind
        ? <span key={part.at} className="ent" data-kind={part.kind}>{part.text}</span>
        : part.text) : line.text}
    </>
  );
});

export const Caption = memo(function Caption({ current, previous, size, english, placeholder, innerRef }: {
  current?: Line;
  previous?: Line;
  size: "small" | "normal" | "large";
  english: boolean;
  placeholder: string;
  innerRef: RefObject<HTMLDivElement | null>;
}) {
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
});
