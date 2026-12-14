import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyTimeline, finishTimeline, receiveCaption, receiveEvidence } from "./timeline.ts";
import { enrichLine } from "./inquiry.ts";

const line = (sequence, revision, finalText, text = "可以发货吗？") => ({
  sequence, revision, text, finalText, startSample: 0, endSample: 24000, english: "", fields: [], gap: false,
});

test("deltas leave history stable and the replay revision rejects stale work", () => {
  let state = receiveCaption(emptyTimeline, line(1, 1, true));
  const history = state.lines;
  state = receiveCaption(state, line(2, 1, false));
  state = receiveCaption(state, line(2, 2, false));
  assert.equal(state.lines, history);
  assert.equal(receiveCaption(state, line(2, 1, true)), state);
  assert.equal(receiveEvidence(state, 2, (row) => enrichLine(row, { revision: 1, english: "old" })), state);
  state = receiveCaption(state, line(2, 2, true));
  assert.equal(receiveCaption(state, line(2, 2, false)), state);
  state = receiveEvidence(state, 1, (row) => enrichLine(row, { revision: 1, english: "first" }));
  assert.equal(state.lines[0].english, "first");
  assert.equal(state.lines[1].english, "");
  assert.equal(state.partial, null);
});

test("a collapsed gap supersedes old drafts and pause cannot finish them twice", () => {
  const partial = receiveCaption(emptyTimeline, line(3, 2, false));
  const gap = receiveCaption(partial, { ...line(5, Number.MAX_SAFE_INTEGER, true), gap: true });
  assert.equal(gap.partial, null);
  assert.equal(receiveCaption(gap, line(4, 1, true)), gap);
  assert.equal(finishTimeline(gap), gap);
  const stopped = finishTimeline(partial);
  assert.equal(stopped.lines[0].gap, true);
  assert.equal(stopped.lines[0].text, "［此段未译］");
  assert.equal(finishTimeline(stopped), stopped);
});
