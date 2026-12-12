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

/** Run `f`; rethrow any failure tagged with `dependency` (an already-tagged one keeps its tag). */
export async function tagged<T>(dependency: FailureCause, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    throw e instanceof DependencyError ? e : new DependencyError(dependency, e);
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
