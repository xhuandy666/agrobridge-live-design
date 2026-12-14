import type { Line } from "./inquiry";

export type Timeline = { lines: Line[]; partial: Line | null };
export const emptyTimeline: Timeline = { lines: [], partial: null };

// The engine serializes caption generation. Keep the one in-progress line
// outside the workbench history so token deltas never rebuild the order.
export function receiveCaption(state: Timeline, line: Line): Timeline {
  const { lines, partial } = state;
  const last = lines.at(-1);
  if (last && line.sequence <= last.sequence) return state;
  if (partial && partial.sequence === line.sequence && partial.revision > line.revision) return state;
  if (!line.finalText) {
    if (partial && partial.sequence > line.sequence) return state;
    return { lines, partial: line };
  }
  return { lines: [...lines, line], partial: partial && partial.sequence > line.sequence ? partial : null };
}

export function receiveEvidence(state: Timeline, sequence: number, apply: (line: Line) => Line): Timeline {
  if (state.partial?.sequence === sequence) {
    const partial = apply(state.partial);
    return partial === state.partial ? state : { ...state, partial };
  }
  // Most evidence arrives just after the last caption. Ignore messages for a
  // discarded range or a superseded connection revision.
  for (let i = state.lines.length - 1; i >= 0; i--) {
    const line = state.lines[i];
    if (line.sequence < sequence) break;
    if (line.sequence !== sequence) continue;
    const updated = apply(line);
    if (updated === line) return state;
    const lines = state.lines.slice();
    lines[i] = updated;
    return { ...state, lines };
  }
  return state;
}

export function finishTimeline(state: Timeline): Timeline {
  if (!state.partial) return state;
  return receiveCaption(state, {
    ...state.partial, text: "［此段未译］", english: "", fields: [], finalText: true, gap: true,
  });
}
