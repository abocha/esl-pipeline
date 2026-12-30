# Generation smoke

A synthetic stack for checking assignment generation in a real browser. The application code is
real. The AI provider is a local stub, so nothing is sent outside this computer and nothing costs
money. Unlike [`smoke:start`](../../../docs/operations/local-product-smoke.md), it needs no Docker,
runs successful generations and starts with an assignment that is ready for the Create step.

Needs: `pnpm install --frozen-lockfile`, PostgreSQL 18 binaries (`PG_BIN` overrides
`C:/Program Files/PostgreSQL/18/bin` on Windows or `PATH` elsewhere) and `redis-server` with
`redis-cli` on `PATH` or, on Windows, in the default WSL distribution.

```powershell
pnpm smoke:generation start                # keep it running; about a minute the first time
pnpm smoke:generation mode success:8000    # what the next AI calls do, and after how many ms
pnpm smoke:generation fault link           # drop part of the browser's connection to the API
pnpm smoke:generation calls                # one line per AI call
pnpm smoke:generation stop                 # stops everything that start launched
pnpm smoke:generation reset                # deletes tmp/generation-smoke, after stop
```

`start` prints `READY` with a throwaway email, password and assignment URL. They are also in
`tmp/generation-smoke/account.json`, next to the logs. Changing the mode needs no restart.

| Mode       | The stub returns                                      |
| ---------- | ----------------------------------------------------- |
| `success`  | A valid assignment; its goal shows the AI call number |
| `invalid`  | An answer with token usage that fails our validation  |
| `rate`     | HTTP 429                                              |
| `server`   | HTTP 500                                              |
| `rejected` | HTTP 400                                              |

| Fault     | The browser loses                                          |
| --------- | ---------------------------------------------------------- |
| `none`    | Nothing; `start` resets to this                            |
| `offline` | Every API request                                          |
| `draft`   | Saving the generated draft                                 |
| `link`    | Attaching the draft; it also stops a new run from starting |

Everything listens on `127.0.0.1` only: frontend 15176, API 18176, PostgreSQL 55476, Redis 56476.
`start` refuses to run when one is taken. Provider error bodies contain `PROVIDER-TEXT-MUST-NOT-LEAK`; it must never reach the
page, a response or `api.log`.

## Check: two tabs, one AI call

1. `pnpm smoke:generation mode success:25000`. Open the assignment URL in tab A and sign in. Open the
   same URL in tab B.
2. Click **Generate** in A, then in B. B says that nothing was sent to the AI. Click it in B again:
   the same.
3. Before 25 seconds pass, open the URL in tab C and click **Generate**. C says that the assignment
   is already being generated.
4. When A shows the draft, its goal ends with `(AI call 1)`. `pnpm smoke:generation calls` prints one
   line. Click **Generate** in B, which still shows no draft: it is refused, and there is still one
   line. Refresh B: the draft appears.

## Check: a failed answer

1. `pnpm smoke:generation mode invalid:3000`, then **Generate** once.
2. The message says that the attempt used AI tokens and may be charged. **Administration → Homework**
   shows the same eight-character reference. `calls` has one more line.

## Check: a paid answer that was not attached

1. `mode success:8000`, click **Generate**, and within 8 seconds run `fault draft` (or `fault link`).
2. After the answer arrives, close every tab of the assignment. Run `fault none` and open the URL in a
   new tab. The draft with that AI call number appears and `calls` has no new line.
3. Repeat step 1 with a second tab open. After the answer arrives, click **Generate** in the second
   tab: it is refused because the AI already answered, and `calls` has no new line.

## Check: a failed replacement keeps the old draft

1. With a draft on the page, set `mode invalid:4000`, click **Generate** and accept the replacement.
   Refresh the only tab before the answer arrives.
2. The failure and its reference appear with **Restore saved draft**. Refresh again: the offer stays.
3. Click it. The old draft returns with its edits, and `calls` has one line for the failed attempt.

The product's daily safety budget also applies here. After about 11 calls generation pauses until the
next day; `stop`, `reset` and `start` give a fresh budget.
