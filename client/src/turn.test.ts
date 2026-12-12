import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { Api } from "./api.ts";
import { ev, FakeDoorman } from "./fake-doorman.ts";
import { isEndOfTurn, isOutage, runTurn } from "./turn.ts";
import { tail } from "./cli.ts";

let fake: FakeDoorman;
afterEach(() => fake?.stop());

async function setup() {
  fake = await new FakeDoorman().start();
  const slept: number[] = [];
  const sleep = async (ms: number) => void slept.push(ms);
  const api = new Api({ baseUrl: fake.url, token: "t", sleep });
  const lines: string[] = [];
  return { api, slept, sleep, lines, print: (l: string) => lines.push(l) };
}

const toolCall = { type: "tool_call", id: "c1", name: "repl", input: { code: "1+1" } };
const text = { type: "text", text: "done" };

test("isEndOfTurn", () => {
  assert.equal(isEndOfTurn(ev(1, "model.response", { body: { content: [text] } })), "end_turn");
  assert.equal(isEndOfTurn(ev(1, "model.response", { body: { content: [text, toolCall] } })), null);
  assert.equal(isEndOfTurn(ev(1, "error", { body: { where: "model.response" } })), "error");
  assert.equal(isEndOfTurn(ev(1, "error", { body: { where: "inbound" } })), null);
  assert.equal(isEndOfTurn(ev(1, "tool.result", { body: {} })), null);
});

test("(d)(g)(j) polls through a tool call to the final response, follows `more`, then stops; no GET during the POST", async () => {
  const s = await setup();
  fake.postDelayMs = 30;
  fake.onPost = (id) => {
    fake.pages = [
      { events: [ev(5, "user.message", { msg_id: id, body: { text: "hi" } })], next_after: 5, more: true },
      { events: [ev(6, "model.response", { body: { content: [toolCall] } })], next_after: 6, more: false },
      { events: [ev(7, "tool.result", { body: { content: "2" } }), ev(8, "model.response", { body: { content: [text] } })], next_after: 8, more: false },
      { events: [ev(9, "lifecycle", { body: { event: "late" } })], next_after: 9, more: false },
    ];
  };
  const r = await runTurn(s.api, "hi", { print: s.print, sleep: s.sleep, after: 4 });
  assert.deepEqual(r, { after: 8, ended: "end_turn" });
  assert.equal(fake.gets().length, 3, "no GET after the end of turn");
  assert.equal(fake.gets()[0]!.path, "/events?after=4&limit=200");
  assert.equal(fake.gets()[1]!.path, "/events?after=5&limit=200");
  assert.deepEqual(s.slept, [1500], "`more` followed without waiting");
  assert.deepEqual(fake.violations, []);
  assert.deepEqual(s.lines, ["you: hi", "→ repl(1+1)", "← 2", "done"]);
});

test("outage: a 5xx on /events shows a notice, checks every minute (or on Enter), then wakes Prime and finishes the turn", async () => {
  const s = await setup();
  const waits: number[] = [];
  fake.onPost = (id) => {
    fake.eventStatuses = [503, 502, 503];
    fake.pages = [{ events: [ev(5, "user.message", { msg_id: id, body: { text: "hi" } }), ev(6, "model.response", { body: { content: [text] } })], next_after: 6, more: false }];
  };
  const r = await runTurn(s.api, "hi", { print: s.print, sleep: s.sleep, after: 4, waitOrEnter: async (ms) => void waits.push(ms) });
  assert.deepEqual(r, { after: 6, ended: "end_turn" });
  assert.deepEqual(waits, [60_000, 60_000, 60_000]);
  assert.match(s.lines[0]!, /^! The agent's storage is unavailable \(GET \/events → 503\)/);
  assert.match(s.lines[1]!, /queued and will run when it's back\. Checking every 60 s; press Enter to check now\./);
  assert.ok(s.lines.includes("· storage is back; waking the agent"));
  assert.equal(fake.requests.filter((q) => q.method === "POST" && q.path === "/wake").length, 1);
});

test("outage: time spent in the outage doesn't count against the turn's timeout", async () => {
  const s = await setup();
  let clock = 0;
  fake.onPost = (id) => {
    fake.eventStatuses = [503];
    // The turn ends only on the GET after recovery, so the deadline is checked after the outage.
    fake.pages = [
      { events: [ev(5, "user.message", { msg_id: id, body: { text: "hi" } })], next_after: 5, more: false },
      { events: [ev(6, "model.response", { body: { content: [text] } })], next_after: 6, more: false },
    ];
  };
  const r = await runTurn(s.api, "hi", { print: s.print, sleep: s.sleep, after: 4, now: () => clock, timeoutMs: 1000, waitOrEnter: async (ms) => void (clock += ms) });
  assert.deepEqual(r, { after: 6, ended: "end_turn" });
});

test("outage: a JSON or programming error is not an outage", () => {
  assert.equal(isOutage(new SyntaxError("Unexpected token")), false);
  assert.equal(isOutage(new TypeError("fetch failed")), true);
});

test("outage: a 4xx on /events is not an outage", async () => {
  const s = await setup();
  fake.onPost = () => void (fake.eventStatuses = [401]);
  await assert.rejects(runTurn(s.api, "hi", { print: s.print, sleep: s.sleep, waitOrEnter: async () => assert.fail("no outage wait") }), /401/);
});

test("(e) an error at model.response ends the turn", async () => {
  const s = await setup();
  fake.onPost = (id) => {
    fake.pages = [{ events: [ev(1, "user.message", { msg_id: id }), ev(2, "error", { body: { where: "model.response", message: "500" } })], next_after: 2, more: false }];
  };
  assert.deepEqual(await runTurn(s.api, "hi", { print: s.print, sleep: s.sleep }), { after: 2, ended: "error" });
});

test("(f) events from an earlier turn don't end this one; (h) timeout", async () => {
  const s = await setup();
  fake.onPost = () => {
    fake.pages = [
      { events: [ev(1, "user.message", { msg_id: "older" }), ev(2, "model.response", { body: { content: [text] } })], next_after: 2, more: false },
    ];
  };
  let t = 0;
  const r = await runTurn(s.api, "hi", { print: s.print, sleep: async (ms) => void (t += ms), now: () => t, timeoutMs: 10_000 });
  assert.deepEqual(r, { after: 2, ended: "timeout" });
  assert.ok(fake.gets().length >= 2);
});

test("tail pages to the end of the log", async () => {
  const s = await setup();
  fake.pages = [
    { events: [ev(1, "x")], next_after: 1, more: true },
    { events: [ev(2, "x")], next_after: 2, more: false },
  ];
  assert.equal(await tail(s.api), 2);
});
