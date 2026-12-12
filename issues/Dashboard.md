# Dashboard

Single-file status. Updated 2026-12-12. The issue files stay authoritative, and `scripts/list-issues.py` ignores this file.

**36 issues: 16 closed, 17 resolved, 1 in progress, 1 blocked, 1 open.** #0034–#0036 are new, filed from reviews.

## Needs you

| # | What | How |
|---|---|---|
| 1 | Real-model demo run (#0017) | Needs a model key in Secrets Manager or Bedrock access, and spends money. The run-book is in the issue |
| 2 | Com self-invoke decision (#0037) | Grant Com a self-invoke, or accept a rare race |
| 3 | Confirm and close | Every `resolved` issue waits for your confirmation; only you can set `closed` |

## 2026-12-12: dependency failures (#0034, resolved)

Prime no longer retries at once or waits in-process when S3, SQS or its self-wake fails. Com wakes it after 15, 30 and 60 s; each retry checks S3 before reading the queue; then the client takes over (notice, re-check every 60 s or on Enter, `POST /wake`). Com also retries model calls. Two live drills on `StzAgent-rene` passed. Details in #0034.

## This run

| Issue | Track | Status | Commit | Review | Live check |
|---|---|---|---|---|---|
| #0031 queue-permission tests | A | resolved | `42d8a27` | APPROVE | n/a |
| #0033 stranded messages | A | resolved | `169c7ce`, `346a135` | BOUNCE, then APPROVE | E2E PASS |
| #0029 Prime self-wake follow-up | B | resolved | with #0033 | APPROVE | E2E PASS |
| #0032 token in Secrets Manager | A | resolved | `79c1648`, `e50d11e` | APPROVE | new token works; old and wrong get 401 |
| #0021 Bedrock adapter | B | resolved | `c7c08b4`, `3dd4dbf` | BOUNCE, then APPROVE | **not run** (no live Bedrock call) |
| #0020 QuickJS in Lambda | B | resolved | `15ffdbc` | APPROVE | 9 of 9 restores pass |
| #0023 end-to-end run | A | resolved | n/a | RESOLVE | E2E PASS; cost ratio 0.23 |
| #0035 empty model replies | B | resolved | `1937430` | APPROVE | normal path only |
| #0017 demo | B | in progress | n/a | mock criteria met | mock PASS; cost ratio 0.21 |
| #0034 dependency-failure back-off | A/B | resolved | `8fbf110`, `4ac1ac6` and the next commit | APPROVE (twice) | 2 outage drills PASS |
| #0037 Com race after 240 s | A | open | n/a | n/a | n/a |
| #0036 remaining test gaps | A/B | open, low priority | `1937430` (part) | partly done | n/a |

`StzAgent-rene` runs `1937430` with the mock model. The shared `demo` stack was not touched.
