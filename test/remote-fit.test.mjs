// Remote backlog fit: a huge run must still arrive as one box (the relay drops bigger boxes whole).
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fitEvents, seal, MAX_BOX } from "../src/remote.mjs";

const key = randomBytes(32);
const make = (list) => ({ push: "backlog", pane: "p1", events: list });

test("a backlog that fits is sent whole", () => {
  const evs = [{ seq: 1, event: { type: "agent_start" } }, { seq: 2, event: { type: "agent_end" } }];
  assert.deepEqual(fitEvents(key, make, evs), evs);
});

test("a backlog too big for one box keeps the newest events (including the end of the run)", () => {
  const evs = Array.from({ length: 40 }, (_, i) => ({ seq: i + 1, event: { type: i === 39 ? "agent_end" : "message_end", text: "x".repeat(40_000) } }));
  assert.ok(seal(key, make(evs)).length > MAX_BOX, "fixture must exceed one box");
  const out = fitEvents(key, make, evs);
  assert.ok(out.length >= 1 && out.length < evs.length, `trimmed to ${out.length} of ${evs.length}`);
  assert.equal(out.at(-1).event.type, "agent_end");
  assert.ok(seal(key, make(out)).length <= MAX_BOX - 50_000);
  assert.deepEqual(out.map((e) => e.seq), evs.slice(-out.length).map((e) => e.seq), "kept events are a suffix");
});
