// stz client: node client/src/cli.ts [--url URL] [--token-env NAME]
// The token is read from an env var (default STZ_API_TOKEN), never a flag,
// so it stays out of shell history and `ps`. It is never printed.

import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { Api } from "./api.ts";
import { runTurn } from "./turn.ts";

/** Page to the end of the log so old history isn't replayed. */
export async function tail(api: Api): Promise<number> {
  let after = -1;
  for (;;) {
    const p = await api.events(after);
    after = p.next_after;
    if (!p.more) return after;
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { url: { type: "string" }, "token-env": { type: "string" } } });
  const url = values.url ?? process.env["STZ_API_URL"];
  const tokenEnv = values["token-env"] ?? "STZ_API_TOKEN";
  const token = process.env[tokenEnv];
  if (!url) throw new Error("no API URL: pass --url or set STZ_API_URL");
  if (!token) throw new Error(`no token: set ${tokenEnv}`);
  const api = new Api({ baseUrl: url, token });
  console.log(`stz client → ${url}`);
  const w = await api.wake();
  console.log(`· wake ${JSON.stringify(w.wake)}`);
  let after = await tail(api);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on("SIGINT", () => {
    rl.close();
    process.exit(0);
  });
  const tty = Boolean(process.stdout.isTTY);
  for (;;) {
    let line: string;
    try {
      line = (await rl.question("> ")).trim();
    } catch {
      break; // stdin closed
    }
    if (line === "/quit") break;
    if (!line) continue;
    try {
      // Enter checks now. The timer is a normal (ref'd) one, so a closed stdin can't let the process exit mid-wait.
      const waitOrEnter = (ms: number) => {
        const ac = new AbortController();
        let t: ReturnType<typeof setTimeout> | undefined;
        const timer = new Promise<void>((r) => (t = setTimeout(() => (ac.abort(), r()), ms)));
        const enter = rl.question("", { signal: ac.signal }).then(() => ac.abort(), () => {});
        return Promise.race([enter, timer]).finally(() => clearTimeout(t)); // Enter: don't hold the process open
      };
      const r = await runTurn(api, line, { print: (l) => console.log(l), after, tty, waitOrEnter });
      after = r.after;
      if (r.ended !== "end_turn") console.log(`· turn ended: ${r.ended}`);
    } catch (e) {
      console.log(`! ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  rl.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => {
    console.error(`! ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
