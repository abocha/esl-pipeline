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
