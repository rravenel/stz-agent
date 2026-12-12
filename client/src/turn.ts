// One conversational turn: post the message, then poll /events until the
// turn ends. Strictly sequential: no GET while the POST is outstanding.
// (The end-of-turn rule is duplicated in scripts/e2e.ts on purpose.)

import { ApiError, type Api, type EventsPage, type LogEvent } from "./api.ts";
import { formatEvent } from "./format.ts";

/** A model.response with no tool_call block, or an error at model.response. */
export function isEndOfTurn(ev: LogEvent): "end_turn" | "error" | null {
  const b = (ev.body ?? {}) as { content?: unknown; where?: unknown };
  if (ev.kind === "model.response" && Array.isArray(b.content)) {
    return b.content.some((c) => (c as { type?: unknown })?.type === "tool_call") ? null : "end_turn";
  }
  if (ev.kind === "error" && b.where === "model.response") return "error";
  return null;
}

export interface TurnOptions {
  print: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollMs?: number;
  timeoutMs?: number;
  after?: number;
  msgId?: string;
  tty?: boolean;
  /** How often to re-check during an outage (default 60 s). */
  outagePollMs?: number;
  /** Wait up to ms, or less if the user asks to check now (the CLI: Enter). Defaults to sleep. */
  waitOrEnter?: (ms: number) => Promise<void>;
}

export const OUTAGE_POLL_MS = 60_000;

/** Doorman or its storage is down (5xx) or unreachable (fetch's TypeError), as opposed to a bad request or a bug. */
export function isOutage(e: unknown): boolean {
  if (e instanceof ApiError) return e.status === null || e.status >= 500;
  return e instanceof TypeError && /fetch failed|network/i.test(e.message);
}

/**
 * The message is safe in Prime's queue, but nothing can run until storage
 * is back (#0034). Tell the user once, check every minute (or on Enter),
 * then wake Prime so the queued message runs.
 */
async function waitOutOutage(api: Api, after: number, o: TurnOptions, first: unknown): Promise<EventsPage> {
  const ms = o.outagePollMs ?? OUTAGE_POLL_MS;
  const wait = o.waitOrEnter ?? o.sleep ?? ((t: number) => new Promise<void>((r) => setTimeout(r, t)));
  o.print(`! The agent's storage is unavailable (${first instanceof Error ? first.message : String(first)}).`);
  o.print(`! Your message is queued and will run when it's back. Checking every ${Math.round(ms / 1000)} s; press Enter to check now.`);
  let page: EventsPage;
  for (;;) {
    await wait(ms);
    try {
      page = await api.events(after);
      break;
    } catch (e) {
      if (!isOutage(e)) throw e;
    }
  }
  o.print("· storage is back; waking the agent");
  await api.wake().catch((e: unknown) => o.print(`! wake failed: ${e instanceof Error ? e.message : String(e)}`));
  return page;
}

export async function runTurn(
  api: Api,
  text: string,
  o: TurnOptions,
): Promise<{ after: number; ended: "end_turn" | "error" | "timeout" }> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const pollMs = o.pollMs ?? 1500;
  let deadline = now() + (o.timeoutMs ?? 15 * 60_000);
  const { msg_id } = await api.postMessage(text, o.msgId);
  let after = o.after ?? -1;
  let seenOurs = false;
  while (now() < deadline) {
    let page: EventsPage;
    try {
      page = await api.events(after);
    } catch (e) {
      if (!isOutage(e)) throw e;
      const t0 = now();
      page = await waitOutOutage(api, after, o, e);
      deadline += now() - t0; // the outage doesn't count against the turn
    }
    for (const ev of page.events) {
      o.print(formatEvent(ev, o.tty ?? false));
      if (ev.kind === "user.message" && ev.msg_id === msg_id) seenOurs = true;
      else if (seenOurs) {
        const end = isEndOfTurn(ev);
        if (end) return { after: Math.max(after, ev.seq), ended: end };
      }
    }
    after = page.next_after;
    if (!page.more) await sleep(pollMs);
  }
  return { after, ended: "timeout" };
}
