// The phone link (src/remote.mjs) against a relay stand-in: no wrangler needed.
// Found in the 0.5.92 stability run (2027-01-02), all fixed here:
//  - a connection that dies without a close was never noticed (tsm said "connected" for 16 minutes);
//  - a note for a turn that ended while the relay was down was lost;
//  - fast streaming went over the relay's budget (20 messages a second): the final text never
//    arrived, and at 200 tokens a second the relay closed the host with 4029;
//  - a torn remote.json was silently replaced: new host id, every phone had to pair again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeRemote, open, seal } from "../src/remote.mjs";
import { realBudget, relay, tsmSocket } from "./standins.mjs";
import { writeFileAtomic } from "../src/atomic.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(f, ms = 8000) {
  const t0 = Date.now();
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() - t0 > ms) return false;
    await sleep(25);
  }
}

const fresh = () => mkdtempSync(join(tmpdir(), "tsm-link-"));
/** A paired computer without phones (the identity pairing would create), so start() connects at once. */
const seed = (dir, relayUrl) => writeFileSync(join(dir, "remote.json"), JSON.stringify({ hostId: "h".repeat(22), hostSecret: "s".repeat(43), relay: relayUrl, phones: {} }));
function remoteFor(dir, R, T, timing = {}) {
  const logs = [];
  const r = makeRemote({ log: (...a) => logs.push(a.join(" ")), sock: T.sock, dir, getConfig: () => ({ relay: R.url, hostName: "test-host" }), version: "0.6.0", timing });
  return { r, logs };
}
/** Pair a phone, make it "online", and collect what the host sends it. */
async function phoneFor(r, R) {
  const { phoneId, uri } = await r.pair("phone");
  const key = Buffer.from(new URL(uri.replace(/^tsmpair:1\?/, "http://x/?")).searchParams.get("k"), "base64url");
  const got = [];
  R.state.rx.set(phoneId, (box) => got.push(open(key, box)));
  R.state.online.add(phoneId);
  R.state.host.send({ type: "phone", phoneId, online: true });
  await until(() => r.status().phones.some((p) => p.online));
  const ask = (id, method, params = {}) => R.state.host.send({ type: "from", phoneId, box: seal(key, { id, method, params, ts: Date.now(), rid: randomUUID() }) });
  return { phoneId, key, got, ask };
}

test("remote link: a connection that dies without a close is noticed and replaced", { timeout: 30000, skip: process.platform === "win32" && "unix socket test" }, async () => {
  const R = await relay(), T = await tsmSocket(), dir = fresh();
  seed(dir, R.url);
  const { r, logs } = remoteFor(dir, R, T, { liveEveryMs: 150, liveTimeoutMs: 100 });
  try {
    r.start();
    assert.ok(await until(() => r.status().connected), "connects");
    assert.equal(R.state.conns, 1);
    assert.ok(await until(() => R.state.answers >= 1), "the relay answers a liveness check first");
    const ph = await phoneFor(r, R);
    R.state.silent = true; // the socket stays open, nothing answers any more
    R.state.rx.delete(ph.phoneId);
    r.notify({ kind: "done", pane: "p1", space: "one" }); // written into the dead connection
    assert.ok(await until(() => !r.status().connected, 5000), "notices the dead connection");
    assert.ok(logs.some((l) => /liveness check failed/.test(l)), logs.join("\n"));
    R.state.silent = false;
    R.state.rx.set(ph.phoneId, (box) => ph.got.push(open(ph.key, box)));
    assert.ok(await until(() => R.state.conns >= 2 && r.status().connected, 8000), "reconnects");
    assert.ok(await until(() => ph.got.some((x) => x.push === "notify" && x.pane === "p1")), "the note lost in the dead connection is sent again");
  } finally { r.stop(); T.close(); R.close(); }
});

test("remote link: a relay that never answers the liveness check keeps its connection (checks switch off)", { timeout: 30000, skip: process.platform === "win32" && "unix socket test" }, async () => {
  const R = await relay(), T = await tsmSocket(), dir = fresh();
  R.state.neverAnswers = true;
  seed(dir, R.url);
  const { r, logs } = remoteFor(dir, R, T, { liveEveryMs: 100, liveTimeoutMs: 50 });
  try {
    r.start();
    assert.ok(await until(() => r.status().connected), "connects");
    await sleep(1200);
    assert.equal(r.status().connected, true);
    assert.equal(R.state.conns, 1, "no reconnect storm");
    assert.ok(logs.some((l) => /does not answer liveness checks/.test(l)), logs.join("\n"));
  } finally { r.stop(); T.close(); R.close(); }
});

test("remote link: notes made while the relay is down arrive once it is back", { timeout: 40000, skip: process.platform === "win32" && "unix socket test" }, async () => {
  const R = await relay(), T = await tsmSocket(), dir = fresh();
  seed(dir, R.url);
  const { r } = remoteFor(dir, R, T);
  try {
    r.start();
    assert.ok(await until(() => r.status().connected), "connects");
    const ph = await phoneFor(r, R);
    assert.equal(r.notify({ kind: "done", pane: "p1", space: "one" }), 1);
    assert.ok(await until(() => ph.got.length === 1), "the first note goes out at once");
    R.state.refuse = true;
    R.state.host.conn.socket.destroy();
    assert.ok(await until(() => !r.status().connected), "relay is down");
    assert.equal(r.notify({ kind: "done", pane: "p1", space: "one", msg: "older" }), 0);
    assert.equal(r.notify({ kind: "blocked", pane: "p1", space: "one" }), 0);
    assert.equal(r.notify({ kind: "done", pane: "p2", space: "one" }), 0);
    assert.equal(r.notify({ kind: "done", pane: "p1", space: "one", msg: "newer" }), 0); // replaces the older p1 note
    for (const msg of ["one", "two"]) assert.equal(r.notify({ kind: "message", pane: "p1", space: "one", from: "p9", msg }), 0); // both kept
    await sleep(1500);
    assert.equal(ph.got.length, 1, "nothing was written into the dead connection");
    R.state.refuse = false;
    assert.ok(await until(() => r.status().connected && ph.got.length >= 6, 20000), "notes arrive after the reconnect");
    await sleep(300);
    // The first note (before the outage) and the five kept ones, each once; the older p1 note was replaced.
    assert.deepEqual(ph.got.filter((x) => x.push === "notify").map((n) => [n.pane, n.kind, n.msg ?? null]), [["p1", "done", null], ["p1", "done", "newer"], ["p1", "blocked", null], ["p2", "done", null], ["p1", "message", "one"], ["p1", "message", "two"]]);
    assert.equal(ph.got.length, 6, "each once");
  } finally { r.stop(); T.close(); R.close(); }
});

test("remote link: a flood of text deltas stays inside the relay's budget and nothing important is dropped", { timeout: 40000, skip: process.platform === "win32" && "unix socket test" }, async () => {
  const R = await relay(), T = await tsmSocket(), dir = fresh();
  R.state.budget = realBudget(R.state);
  seed(dir, R.url);
  const { r } = remoteFor(dir, R, T);
  try {
    r.start();
    assert.ok(await until(() => r.status().connected), "connects");
    const ph = await phoneFor(r, R);
    ph.ask("s1", "stream", { pane: "p1" });
    assert.ok(await until(() => ph.got.some((x) => x.id === "s1")), "the phone's stream request is answered");
    const before = R.state.hostMsgs;
    // An agent streaming 600 tokens at once, a tool printing 50 partial results, then the end of
    // the message and of the run; a phone request and a note in the middle of it.
    const want = Array.from({ length: 600 }, (_, i) => `w${i} `).join("");
    for (let i = 0; i < 600; i++) T.emit("p1", { type: "event", seq: i + 1, event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `w${i} ` } } });
    for (let i = 0; i < 50; i++) T.emit("p1", { type: "event", seq: 1000 + i, event: { type: "tool_execution_update", toolCallId: "c1", partialResult: { content: [{ type: "text", text: "x".repeat(i) }] } } });
    T.emit("p1", { type: "event", seq: 2000, event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "full text" }] } } });
    T.emit("p1", { type: "event", seq: 2001, event: { type: "agent_end" } });
    ph.ask("q1", "hello");
    r.notify({ kind: "done", pane: "p1", space: "one" });
    assert.ok(await until(() => ph.got.some((x) => x.id === "q1") && ph.got.some((x) => x.push === "event" && x.seq === 2001) && ph.got.some((x) => x.push === "notify") && ph.got.some((x) => x.push === "event" && x.seq === 2000), 10000), "reply, message_end, agent_end and the note all arrive");
    const ev = ph.got.filter((x) => x.push === "event");
    assert.equal(ev.filter((x) => x.event.type === "message_update").map((x) => x.event.assistantMessageEvent.delta).join(""), want, "every token, in order");
    assert.equal(ev.filter((x) => x.event.type === "tool_execution_update").at(-1).event.partialResult.content[0].text.length, 49, "the tool's newest output");
    assert.ok(ph.got.find((x) => x.id === "q1").result.host === "test-host");
    assert.equal(R.state.dropped, 0, "the relay dropped nothing");
    assert.ok(R.state.hostMsgs - before <= 60, `655 events became ${R.state.hostMsgs - before} messages`);
  } finally { r.stop(); T.close(); R.close(); }
});

test("remote link: two panes streaming at once never mix their text", { timeout: 40000, skip: process.platform === "win32" && "unix socket test" }, async () => {
  const R = await relay(), T = await tsmSocket(), dir = fresh();
  R.state.budget = realBudget(R.state);
  seed(dir, R.url);
  const { r } = remoteFor(dir, R, T);
  try {
    r.start();
    assert.ok(await until(() => r.status().connected), "connects");
    const ph = await phoneFor(r, R);
    ph.ask("a", "stream", { pane: "p1" }); ph.ask("b", "stream", { pane: "p2" });
    assert.ok(await until(() => ["a", "b"].every((id) => ph.got.some((x) => x.id === id))), "both streams open");
    for (let i = 0; i < 300; i++) for (const p of ["p1", "p2"]) T.emit(p, { type: "event", seq: i + 1, event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `${p}-${i} ` } } });
    for (const p of ["p1", "p2"]) T.emit(p, { type: "event", seq: 400, event: { type: "agent_end" } });
    const of = (p) => ph.got.filter((x) => x.push === "event" && x.pane === p);
    assert.ok(await until(() => ["p1", "p2"].every((p) => of(p).some((x) => x.event.type === "agent_end")), 15000), "both runs end");
    for (const p of ["p1", "p2"]) assert.equal(of(p).map((x) => x.event.assistantMessageEvent?.delta || "").join(""), Array.from({ length: 300 }, (_, i) => `${p}-${i} `).join(""), p);
    assert.equal(R.state.dropped, 0);
  } finally { r.stop(); T.close(); R.close(); }
});

test("remote link: a torn remote.json is kept, never replaced; pairing says what to do", { timeout: 30000, skip: process.platform === "win32" && "unix socket test" }, async () => {
  const R = await relay(), T = await tsmSocket(), dir = fresh();
  const good = JSON.stringify({ hostId: "h".repeat(22), hostSecret: "s".repeat(43), relay: R.url, phones: { abc: { name: "old phone", key: "k", added: "2027-01-01" } } }, null, 2);
  const torn = good.slice(0, Math.floor(good.length / 2));
  writeFileSync(join(dir, "remote.json"), torn);
  const { r } = remoteFor(dir, R, T);
  try {
    assert.deepEqual(r.status().phones, []);
    await assert.rejects(r.pair("new phone"), /remote\.json was unreadable and is kept as .*restore it.*remove remote\.json/s);
    assert.equal(readFileSync(join(dir, "remote.json"), "utf8"), torn, "the file is untouched");
    const kept = readdirSync(dir).filter((f) => /^remote\.json\.bad-/.test(f));
    assert.equal(kept.length, 1);
    assert.equal(readFileSync(join(dir, kept[0]), "utf8"), torn);
    if (process.platform !== "win32") assert.equal(statSync(join(dir, kept[0])).mode & 0o777, 0o600);
    await assert.rejects(r.pair("again"), /unreadable/);
    assert.equal(readdirSync(dir).filter((f) => /\.bad-/.test(f)).length, 1, "one copy, not one per try");
  } catch (e) { r.stop(); T.close(); R.close(); throw e; }
  // Restoring it, without a restart: same host, the old phone still paired.
  writeFileSync(join(dir, "remote.json"), good);
  const r2 = r;
  try {
    await r2.pair("second");
    assert.equal(r2.status().hostId, "h".repeat(22));
    assert.deepEqual(r2.status().phones.map((p) => p.name).sort(), ["old phone", "second"]);
    if (process.platform !== "win32") assert.equal(statSync(join(dir, "remote.json")).mode & 0o777, 0o600, "still private");
  } finally { r2.stop(); T.close(); R.close(); }
});

test("atomic write: a file is replaced in one step, keeps its permissions, leaves no temp files", () => {
  const dir = fresh(), f = join(dir, "a.json");
  writeFileSync(f, "old");
  chmodSync(f, 0o600);
  writeFileAtomic(f, "new", 0o600);
  assert.equal(readFileSync(f, "utf8"), "new");
  if (process.platform !== "win32") assert.equal(statSync(f).mode & 0o777, 0o600);
  writeFileAtomic(join(dir, "b.json"), "x");
  assert.equal(readFileSync(join(dir, "b.json"), "utf8"), "x");
  assert.deepEqual(readdirSync(dir).sort(), ["a.json", "b.json"]);
});

// From p249's review of PR #1.
const noUnix = { timeout: 30000, skip: process.platform === "win32" && "unix socket test" };
test("remote link: a note written just before the connection closes normally is sent again", noUnix, async () => {
  const R = await relay(), T = await tsmSocket(), dir = fresh();
  seed(dir, R.url);
  const { r } = remoteFor(dir, R, T);
  try {
    r.start();
    assert.ok(await until(() => r.status().connected));
    const ph = await phoneFor(r, R), rx = R.state.rx.get(ph.phoneId);
    R.state.rx.delete(ph.phoneId); // packets lost
    r.notify({ kind: "message", pane: "p1", space: "one", from: "x", msg: "lost?" });
    await sleep(100);
    R.state.host.conn.socket.destroy();
    assert.ok(await until(() => !r.status().connected));
    R.state.rx.set(ph.phoneId, rx);
    assert.ok(await until(() => ph.got.some((x) => x.msg === "lost?")), "arrives after the reconnect");
  } finally { r.stop(); T.close(); R.close(); }
});

test("remote link: a note still waiting in the pacing queue survives a close; an answered check does not count it as sent", noUnix, async () => {
  const R = await relay(), T = await tsmSocket(), dir = fresh();
  seed(dir, R.url);
  const { r } = remoteFor(dir, R, T, { liveEveryMs: 50 });
  try {
    r.start();
    assert.ok(await until(() => r.status().connected));
    const ph = await phoneFor(r, R);
    ph.ask("s1", "stream", { pane: "p1" });
    assert.ok(await until(() => ph.got.some((x) => x.id === "s1")));
    for (let i = 0; i < 80; i++) T.emit("p1", { type: "event", seq: i, event: { type: "tool_execution_start", toolCallId: "c" + i } });
    await sleep(100);
    r.notify({ kind: "message", pane: "p1", space: "one", from: "x", msg: "queued?" });
    const answers = R.state.answers;
    assert.ok(await until(() => R.state.answers >= answers + 2), "checks are answered while it waits");
    assert.ok(!ph.got.some((x) => x.msg === "queued?"), "still in the queue");
    R.state.host.conn.socket.destroy();
    assert.ok(await until(() => !r.status().connected));
    assert.ok(await until(() => ph.got.some((x) => x.msg === "queued?")), "arrives after the reconnect");
  } finally { r.stop(); T.close(); R.close(); }
});

test("remote link: a note that arrived is not repeated by a later reconnect; a phone that left meanwhile gets a push", noUnix, async () => {
  const R = await relay(), T = await tsmSocket(), dir = fresh();
  seed(dir, R.url);
  const { r } = remoteFor(dir, R, T, { proveAfterMs: 50 });
  try {
    r.start();
    assert.ok(await until(() => r.status().connected));
    const ph = await phoneFor(r, R), answers = R.state.answers;
    r.notify({ kind: "message", pane: "p1", space: "one", from: "x", msg: "once" });
    assert.ok(await until(() => ph.got.some((x) => x.msg === "once") && R.state.answers > answers), "arrived and proven");
    await sleep(100);
    R.state.online.delete(ph.phoneId);
    R.state.host.conn.socket.destroy();
    assert.ok(await until(() => !r.status().connected));
    assert.ok(await until(() => r.status().connected));
    await sleep(300);
    assert.equal(ph.got.filter((x) => x.msg === "once").length, 1);
    assert.equal(r.status().phones.some((p) => p.online), false, "not taken for online any more");
  } finally { r.stop(); T.close(); R.close(); }
});

for (const [name, prep] of [
  ["an empty remote.json", (f) => writeFileSync(f, "")],
  ["a remote.json that may not be read", (f) => { writeFileSync(f, JSON.stringify({ hostId: "OLD", hostSecret: "s", phones: {} })); chmodSync(f, 0); }],
]) test(`remote link: ${name} is refused, not replaced by a new identity`, { ...noUnix, skip: noUnix.skip || (process.getuid?.() === 0 && "root reads everything") }, async () => {
  const R = await relay(), T = await tsmSocket(), dir = fresh(), f = join(dir, "remote.json");
  prep(f);
  const size = statSync(f).size, { r, logs } = remoteFor(dir, R, T);
  try {
    await assert.rejects(r.pair("p"), /unreadable/);
    assert.equal(r.status().hostId, null);
    assert.equal(statSync(f).size, size, "untouched");
    assert.ok(logs.some((l) => /unreadable/.test(l)));
  } finally { r.stop(); T.close(); R.close(); }
});
