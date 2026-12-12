// Failures of the services Prime depends on (#0034). Tagged where they
// happen, so the crash path can tell "S3 is down" from a bug: a dependency
// failure gets a delayed retry through Com, a bug keeps the old crash path.

import type { FailureCause } from "../../shared/src/envelope.ts";
import type { ObjectStore } from "./store.ts";

export class DependencyError extends Error {
  readonly dependency: FailureCause;
  constructor(dependency: FailureCause, inner: unknown) {
    super(inner instanceof Error ? inner.message : String(inner), { cause: inner });
    this.name = "DependencyError";
    this.dependency = dependency;
  }
}

/** The failed dependency behind an error, or null for anything else. */
export function dependencyOf(e: unknown): FailureCause | null {
  return e instanceof DependencyError ? e.dependency : null;
}

interface SdkError {
  name?: unknown;
  $metadata?: { httpStatusCode?: unknown };
}
const TRANSIENT_NAMES = new Set([
  "SlowDown", "ServiceUnavailable", "InternalError", "RequestTimeout", "RequestTimeTooSkewed",
  "ThrottlingException", "TooManyRequestsException", "Throttling", "TimeoutError", "AbortError",
]);

/**
 * Does this look like the service is down or overloaded (worth waiting for),
 * rather than a bug or bad config (AccessDenied, NoSuchBucket, validation)?
 * 5xx, 429, throttling, timeouts, and errors with no HTTP response at all.
 */
export function isTransient(e: unknown): boolean {
  const err = (e ?? {}) as SdkError;
  const status = err.$metadata?.httpStatusCode;
  if (typeof status === "number") return status >= 500 || status === 429 || TRANSIENT_NAMES.has(String(err.name));
  return true; // no response: network, DNS, connection reset
}

/** Run `f`; tag a transient failure with `dependency` (an already-tagged one keeps its tag). Others pass through. */
export async function tagged<T>(dependency: FailureCause, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof DependencyError || !isTransient(e)) throw e;
    throw new DependencyError(dependency, e);
  }
}

/** An ObjectStore whose every failure is a DependencyError("s3"). */
export function taggedStore(s: ObjectStore): ObjectStore {
  return {
    get: (k) => tagged("s3", () => s.get(k)),
    put: (k, b) => tagged("s3", () => s.put(k, b)),
    putIfAbsent: (k, b) => tagged("s3", () => s.putIfAbsent(k, b)),
    list: (p) => tagged("s3", () => s.list(p)),
    delete: (k) => tagged("s3", () => s.delete(k)),
  };
}

/** Where the S3 check writes and reads back. */
export const HEALTH_KEY = "health/prime";

/** Write a tiny object and read it back: proves the reads and writes a run needs. */
export async function probeStore(s: ObjectStore, now: Date): Promise<void> {
  const v = now.toISOString();
  await s.put(HEALTH_KEY, v);
  const got = await s.get(HEALTH_KEY);
  if (got === null || new TextDecoder().decode(got) !== v) throw new Error("S3 check: read-back mismatch");
}
