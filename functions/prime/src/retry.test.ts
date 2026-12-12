// #0034: a dependency failure (S3, SQS, Lambda) makes Prime release its
// messages and ask Com to wake it after a back-off, instead of retrying at
// once or waiting in-process. A retry wake after S3 failed checks S3 before
// reading the queue, so an ongoing outage never uses up receive counts.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Comms } from "../../shared/src/comms.ts";
import type { WakeAfterBody } from "../../shared/src/envelope.ts";
import { HEALTH_KEY } from "./dependency.ts";
import type { MemoryStore, ObjectStore } from "./store.ts";
import { World } from "./test-world.ts";

/** A store that fails every call while `down.on` is set. */
function flaky(down: { on: boolean }) {
  return (s: MemoryStore): ObjectStore => {
    const gate = <T>(f: () => Promise<T>) => (down.on ? Promise.reject(Object.assign(new Error("S3 503 SlowDown"), { name: "ServiceUnavailable" })) : f());
    return {
      get: (k) => gate(() => s.get(k)),
      put: (k, b) => gate(() => s.put(k, b)),
      putIfAbsent: (k, b) => gate(() => s.putIfAbsent(k, b)),
      list: (p) => gate(() => s.list(p)),
      delete: (k) => gate(() => s.delete(k)),
    };
  };
}

function world(down: { on: boolean }) {
  const scheduled: WakeAfterBody[] = [];
  const selfWakes: string[] = [];
  let commsMade = 0;
  const w = new World({
    wrapStore: flaky(down),
    wrapComms: (c: Comms) => (commsMade++, c),
    deps: {
      scheduleRetry: async (b) => void scheduled.push(b),
      selfWake: async (e) => void selfWakes.push(e.reason),
    },
  });
  return { w, scheduled, selfWakes, commsMade: () => commsMade };
}

const retry = (attempt: number, since = "2026-12-11T00:00:00.000Z") => ({ reason: "retry", cause: "s3" as const, attempt, since });

test("S3 fails mid-run: messages are released, Com is asked for a wake in 15 s, no immediate self-wake", async () => {
  const down = { on: false };
  const { w, scheduled, selfWakes } = world(down);
  w.say("hi", "u1");
  const orig = w.store.put.bind(w.store);
  // S3 goes down at the first checkpoint write.
  w.store.put = async (k, b) => {
    if (k.includes("state.json")) down.on = true;
    return orig(k, b);
  };
  await assert.rejects(w.run(), /S3 503 SlowDown/);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]!.delay_s, 15);
  assert.deepEqual({ ...scheduled[0]!.wake, since: "x" }, { reason: "retry", cause: "s3", attempt: 1, since: "x" });
  assert.deepEqual(selfWakes, []);
  assert.equal(w.primeQueue().length, 1, "the message is back in the queue, not lost or invisible");
});

test("retry wake while S3 is still down: no comms worker (the queue is never read), next wake in 30 s, same `since`", async () => {
  const down = { on: true };
  const { w, scheduled, commsMade } = world(down);
  w.say("hi", "u1");
  const r = await w.handler(retry(1), { awsRequestId: "r" });
  assert.equal(r.exit, "retry_wait");
  assert.equal(commsMade(), 0);
  assert.deepEqual(scheduled, [{ delay_s: 30, wake: retry(2) }]);
  assert.equal(w.primeQueue().length, 1);
});

test("the third retry fails too: Prime gives up and schedules nothing (the client takes over)", async () => {
  const { w, scheduled, commsMade } = world({ on: true });
  assert.equal((await w.handler(retry(2), {})).exit, "retry_wait");
  assert.deepEqual(scheduled.map((s) => s.delay_s), [60]);
  scheduled.length = 0;
  assert.equal((await w.handler(retry(3), {})).exit, "retry_wait");
  assert.deepEqual(scheduled, []);
  assert.equal(commsMade(), 0);
});

test("retry wake with S3 back: the check passes and the queued message is processed", async () => {
  const { w, scheduled } = world({ on: false });
  w.say("hi", "u1");
  const r = await w.handler(retry(2), { awsRequestId: "r" });
  assert.equal(r.exit, "idle");
  assert.equal(r.processed, 1);
  assert.ok(w.store.objects.has(HEALTH_KEY));
  assert.deepEqual(scheduled, []);
  assert.equal((await w.takeRequests()).length, 1, "the model call went out");
});

test("a normal wake never runs the S3 check", async () => {
  const { w } = world({ on: false });
  w.say("hi", "u1");
  await w.run();
  assert.equal(w.store.objects.has(HEALTH_KEY), false);
});

test("a bug (not a dependency failure) keeps the old crash path: immediate self-wake, nothing scheduled", async () => {
  const scheduled: WakeAfterBody[] = [];
  const selfWakes: string[] = [];
  const w = new World({
    wrapComms: (c) => ({ ...bindAll(c), stop: async () => (await c.stop(), { released: 1 }) }),
    deps: {
      adapter: { provider: "mock", toRequest: () => { throw new Error("bug"); }, fromResponse: () => ({ content: [], stop: "end_turn" }) },
      scheduleRetry: async (b) => void scheduled.push(b),
      selfWake: async (e) => void selfWakes.push(e.reason),
    },
  });
  w.say("hi", "u1");
  await assert.rejects(w.run(), /bug/);
  assert.deepEqual(scheduled, []);
  assert.deepEqual(selfWakes, ["continue"]);
});

function bindAll(c: Comms): Comms {
  return {
    get self() { return c.self; },
    send: c.send.bind(c),
    onMessage: c.onMessage.bind(c),
    deleteMessage: c.deleteMessage.bind(c),
    release: c.release.bind(c),
    unackedCount: c.unackedCount.bind(c),
    finalPoll: c.finalPoll.bind(c),
    stop: c.stop.bind(c),
  };
}

test("isTransient: 5xx, throttling and no-response failures back off; AccessDenied and NoSuchBucket don't", async () => {
  const { isTransient } = await import("./dependency.ts");
  const sdk = (name: string, httpStatusCode: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode } });
  assert.equal(isTransient(sdk("SlowDown", 503)), true);
  assert.equal(isTransient(sdk("InternalError", 500)), true);
  assert.equal(isTransient(sdk("TooManyRequestsException", 429)), true);
  assert.equal(isTransient(new TypeError("fetch failed")), true);
  assert.equal(isTransient(sdk("AccessDenied", 403)), false);
  assert.equal(isTransient(sdk("NoSuchBucket", 404)), false);
});

test("a retry wake for another cause also checks S3 first, and keeps its cause", async () => {
  const { w, scheduled, commsMade } = world({ on: true });
  const r = await w.handler({ ...retry(1), cause: "lambda" }, {});
  assert.equal(r.exit, "retry_wait");
  assert.equal(commsMade(), 0);
  assert.equal(scheduled[0]!.wake.cause, "lambda");
});

test("a bug whose self-wake also fails falls back to Com's delayed wake", async () => {
  const scheduled: WakeAfterBody[] = [];
  const w = new World({
    wrapComms: (c) => ({ ...bindAll(c), stop: async () => (await c.stop(), { released: 1 }) }),
    deps: {
      adapter: { provider: "mock", toRequest: () => { throw new Error("bug"); }, fromResponse: () => ({ content: [], stop: "end_turn" }) },
      scheduleRetry: async (b) => void scheduled.push(b),
      selfWake: async () => { throw Object.assign(new Error("Rate exceeded"), { name: "TooManyRequestsException", $metadata: { httpStatusCode: 429 } }); },
    },
  });
  w.say("hi", "u1");
  await assert.rejects(w.run(), /bug/);
  assert.deepEqual(scheduled.map((s) => [s.delay_s, s.wake.cause]), [[15, "lambda"]]);
});

test("a 4xx from S3 (AccessDenied) is a bug, not an outage: immediate self-wake, nothing scheduled", async () => {
  const scheduled: WakeAfterBody[] = [];
  const selfWakes: string[] = [];
  const denied = () => Promise.reject(Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }));
  const w = new World({
    wrapStore: (s) => ({ get: (k) => s.get(k), list: (p) => s.list(p), put: (k, b) => (k.includes("state.json") ? denied() : s.put(k, b)), putIfAbsent: (k, b) => s.putIfAbsent(k, b), delete: (k) => s.delete(k) }),
    wrapComms: (c) => ({ ...bindAll(c), stop: async () => (await c.stop(), { released: 1 }) }),
    deps: { scheduleRetry: async (b) => void scheduled.push(b), selfWake: async (e) => void selfWakes.push(e.reason) },
  });
  w.say("hi", "u1");
  await assert.rejects(w.run(), /Access Denied/);
  assert.deepEqual(scheduled, []);
  assert.deepEqual(selfWakes, ["continue"]);
});
