// Com's main thread (spec §6, protocol §6, §7.2): accept http.requests from
// Prime, run them (real fetch or mock://), stream each body to S3 and send
// exactly one terminal http.response. Everything external is injected.

import type { Comms, Delivery } from "../../shared/src/comms.ts";
import type { WakeResult } from "../../shared/src/comms-core.ts";
import type { EnvelopeFor, HttpRequestBody, HttpResponseBody } from "../../shared/src/envelope.ts";
import { RETRY_DELAYS_S } from "../../shared/src/retry.ts";
import { responseBodyKey } from "../../shared/src/s3-keys.ts";
import { applyAuth, type SecretSource } from "./auth.ts";
import { MOCK_SCRIPT_KEY, mockRespond, type MockStep } from "./mock.ts";

export interface ComStore {
  getText(key: string): Promise<string | null>;
  /** Stream to S3 without buffering the whole body. */
  putStream(key: string, body: ReadableStream<Uint8Array>, contentType?: string): Promise<void>;
  getJSONOrNull<T>(key: string): Promise<T | null>;
}

export interface ComDeps {
  comms: Comms;
  store: ComStore;
  secrets: SecretSource;
  fetch: typeof fetch;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  now(): number;
  log(e: Record<string, unknown>): void;
  /** Epoch ms when this Lambda run is killed. */
  runEndsAtMs: number;
  delayScale?: number;
  checkEveryMs?: number;
  finalPollMs?: number;
  /** Abort in-flight work and exit when less than this much run time is left. */
  exitMarginMs?: number;
  /** Invoke Prime with a payload (wake.after, #0034). Retried here on invoke errors. */
  wakePrime?: (payload: object) => Promise<WakeResult>;
  /** Back-off before each model-call retry, in ms (default 15/30/60 s). */
  modelRetryDelaysMs?: readonly number[];
  /** Request ids already accepted, shared across the comms workers of one Lambda run. */
  seen?: Set<string>;
}

/** Statuses worth retrying for a model call. */
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);

/** The request never got a response (DNS, connection reset …), as opposed to S3 or auth failing. */
class FetchFailed extends Error {
  override readonly cause: unknown;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.cause = cause;
  }
}

const KEPT_HEADERS = ["content-type", "request-id", "x-request-id"];

export class ComCore {
  private readonly d: ComDeps;
  private readonly seen: Set<string>;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly runAbort = new AbortController();
  handled = 0;

  constructor(deps: ComDeps) {
    this.d = deps;
    this.seen = deps.seen ?? new Set();
    deps.comms.onMessage((m) => this.accept(m));
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  /** Until idle (protocol §7.2) or the run deadline. */
  async run(): Promise<"idle" | "deadline"> {
    const every = this.d.checkEveryMs ?? 250;
    for (;;) {
      if (this.d.runEndsAtMs - this.d.now() < (this.d.exitMarginMs ?? 10_000)) {
        this.runAbort.abort(new Error("run deadline"));
        this.d.log({ kind: "exit_deadline", in_flight: this.inFlight.size });
        return "deadline";
      }
      if (this.inFlight.size === 0 && this.d.comms.unackedCount() === 0) {
        const empty = await this.d.comms.finalPoll(this.d.finalPollMs ?? 2000);
        if (empty && this.inFlight.size === 0 && this.d.comms.unackedCount() === 0) return "idle";
        continue;
      }
      await new Promise((r) => setTimeout(r, every));
    }
  }

  private accept({ msg, receipt }: Delivery): void {
    if (msg.type === "wake.after") return this.acceptWakeAfter(msg, receipt);
    if (msg.type !== "http.request") {
      this.d.log({ kind: "unexpected", type: msg.type, msg_id: msg.msg_id });
      void this.d.comms.deleteMessage(receipt).catch(() => {});
      return;
    }
    const id = msg.body.request_id;
    void this.d.comms.deleteMessage(receipt).catch((e: unknown) => this.d.log({ kind: "delete-failed", error: String(e) }));
    if (this.seen.has(id)) {
      this.d.log({ kind: "duplicate", request_id: id });
      return;
    }
    this.seen.add(id);
    const p = this.process(msg).finally(() => this.inFlight.delete(p));
    this.inFlight.add(p);
  }

  /** Hold the delay here (128 MB), then wake Prime with the payload. Counts as in-flight work, so Com stays up. */
  private acceptWakeAfter(msg: EnvelopeFor<"wake.after">, receipt: string): void {
    void this.d.comms.deleteMessage(receipt).catch((e: unknown) => this.d.log({ kind: "delete-failed", error: String(e) }));
    if (this.seen.has(msg.msg_id)) return this.d.log({ kind: "duplicate", msg_id: msg.msg_id });
    this.seen.add(msg.msg_id);
    const { delay_s, wake } = msg.body;
    this.d.log({ kind: "wake_after", delay_s, cause: wake.cause, attempt: wake.attempt });
    const p = this.wakeLater(delay_s * 1000, wake).finally(() => this.inFlight.delete(p));
    this.inFlight.add(p);
  }

  private async wakeLater(ms: number, payload: object): Promise<void> {
    try {
      await this.d.sleep(ms, this.runAbort.signal);
    } catch {
      return this.d.log({ kind: "wake_after_aborted" }); // the run deadline: the client is the backstop
    }
    if (!this.d.wakePrime) return this.d.log({ kind: "wake_after_failed", error: "no wakePrime configured" });
    for (let i = 1; i <= 3; i++) {
      const r = await this.d.wakePrime(payload).catch((e: unknown): WakeResult => ({ kind: "error", detail: String(e) }));
      this.d.log({ kind: "wake_after_sent", result: r });
      // started: it runs now; running: a live Prime sees the queue itself; failed: Prime's own handling applies.
      if (r.kind !== "error") return;
      if (i < 3) await this.d.sleep(2000, this.runAbort.signal).catch(() => {});
    }
  }

  private async process(msg: EnvelopeFor<"http.request">): Promise<void> {
    const req = msg.body;
    const start = this.d.now();
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error("timeout")), req.timeout_s * 1000);
    const signal = AbortSignal.any([timeout.signal, this.runAbort.signal]);
    let out: Omit<HttpResponseBody, "request_id" | "elapsed_ms">;
    try {
      out = await this.executeWithRetries(req, signal, start, timeout.signal);
    } catch (e) {
      const error = timeout.signal.aborted
        ? `timeout after ${req.timeout_s}s`
        : this.runAbort.signal.aborted
          ? "aborted: com run deadline"
          : e instanceof Error
            ? e.message
            : String(e);
      out = { ok: false, error };
    } finally {
      clearTimeout(timer);
    }
    this.handled++;
    const body: HttpResponseBody = { request_id: req.request_id, ...out, elapsed_ms: this.d.now() - start };
    this.d.log({ kind: "response", request_id: req.request_id, ok: body.ok, status: body.status, bytes: body.bytes, error: body.error });
    this.d.comms.send("prime", "http.response", body, { corr_id: req.request_id });
  }

  /**
   * Model calls only: on 408/429/5xx/529 or a network error, wait and try
   * again (15/30/60 s) while the request's timeout allows. Prime sleeps
   * meanwhile. REPL fetches are never retried: the script sees res.status.
   */
  private async executeWithRetries(
    req: HttpRequestBody,
    signal: AbortSignal,
    start: number,
    timedOut: AbortSignal,
  ): Promise<Omit<HttpResponseBody, "request_id" | "elapsed_ms">> {
    const delays = req.purpose === "model" ? (this.d.modelRetryDelaysMs ?? RETRY_DELAYS_S.map((s) => s * 1000)) : [];
    for (let attempt = 0; ; attempt++) {
      let out: Omit<HttpResponseBody, "request_id" | "elapsed_ms"> | null = null;
      let error: unknown = null;
      try {
        out = await this.execute(req, signal);
      } catch (e) {
        if (!(e instanceof FetchFailed) || signal.aborted) throw e instanceof FetchFailed ? e.cause : e;
        error = e.cause;
      }
      const retryable = out ? RETRYABLE_STATUS.has(out.status ?? 0) : true;
      const delay = delays[attempt];
      const fits = delay !== undefined && this.d.now() - start + delay < req.timeout_s * 1000;
      if (!retryable || !fits || timedOut.aborted) {
        if (out) return out;
        throw error;
      }
      this.d.log({ kind: "model_retry", request_id: req.request_id, attempt: attempt + 1, delay_ms: delay, status: out?.status, error: out ? undefined : String(error) });
      await this.d.sleep(delay, signal);
    }
  }

  private async execute(req: HttpRequestBody, signal: AbortSignal): Promise<Omit<HttpResponseBody, "request_id" | "elapsed_ms">> {
    const reqBody = req.body_ref ? await this.d.store.getText(req.body_ref) : null;
    if (req.body_ref && reqBody === null) throw new Error(`request body ${req.body_ref} not found`);
    let res: Response;
    if (req.url.startsWith("mock://")) {
      res = await mockRespond(
        req.url,
        reqBody,
        {
          sleep: this.d.sleep,
          delayScale: this.d.delayScale ?? 1,
          loadScript: () => this.d.store.getJSONOrNull<MockStep[]>(MOCK_SCRIPT_KEY),
        },
        signal,
      );
    } else {
      const headers = await applyAuth(req, this.d.secrets, reqBody);
      try {
        res = await this.d.fetch(req.url, { method: req.method, headers, ...(reqBody !== null ? { body: reqBody } : {}), signal });
      } catch (e) {
        throw new FetchFailed(e);
      }
    }
    const headers: Record<string, string> = {};
    for (const h of KEPT_HEADERS) {
      const v = res.headers.get(h);
      if (v !== null) headers[h] = v;
    }
    const key = responseBodyKey(req.request_id);
    let bytes = 0;
    const counter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        bytes += chunk.byteLength;
        ctl.enqueue(chunk);
      },
    });
    const source = res.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() });
    await this.d.store.putStream(key, source.pipeThrough(counter, { signal }), headers["content-type"]);
    return { ok: res.ok, status: res.status, headers, body_ref: key, bytes };
  }
}
