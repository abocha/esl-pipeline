# ESL Tutor income reporting

“Сделай инфографику по моим доходам в ESL” asks for received payments and a separately labeled lesson-credit forecast. Use the requested calendar month in the workspace timezone, or the current workspace-local month when the tutor leaves it open.

The candidate is an internal Business application read. `getTutorIncomeInfographic` uses one read-only snapshot and returns a standalone Russian-language infographic. Each currency has its own scale and receipt table. Taught value uses the configured Business rate. Future coverage uses available scheduled chargeable lessons and signed balances. The output separates the existing deficit from upcoming uncovered lessons, leaves possible receipt amount and date unknown, and omits workspace, learner and lesson identifiers.

## Preview with fictional records

After the backend build, run from the repository root:

```powershell
@'
import { readFileSync } from 'node:fs';
import { renderTutorIncomeInfographic } from './packages/batch-backend/dist/application/tutor-income-infographic.js';
const fixture = './packages/batch-backend/tests/fixtures/business-cash-flow-report.synthetic.json';
process.stdout.write(renderTutorIncomeInfographic(JSON.parse(readFileSync(fixture, 'utf8'))));
'@ | node --input-type=module | Set-Content -Encoding utf8 -LiteralPath "$env:TEMP/esl-income-preview.html"
```

Open the file locally. The fixture has USD 120 and EUR 50 in received payments, USD 30 in taught value, and two covered lessons followed by one uncovered lesson. It requires no Connector connection or external resources.

## Discovery and permissions

The private pilot tool is `get_workspace_income_report`. Its only input is an optional month in `YYYY-MM` format. Discovery requires an authenticated private v3 connection bound to the Default workspace. The OAuth grant selects the workspace. The tool requires fresh `teaching_context.read income_report.read` consent from an active owner of the canonical Default workspace. It excludes archived learners, unassigned learners or records, and records belonging to another workspace. Business totals can differ because Business includes archived receipts and legacy default-workspace records. Do not reconstruct a workspace report by enumerating students or reading individual billing histories.

## Review and owner opt-in

1. In a disposable database, apply migrations 0082 and 0083 and run the OAuth PostgreSQL fixtures matching `workspace income report` and `requires explicit billing consent`. Confirm the separate authorization challenge and the behavior with the pilot flag off.
2. After rollout approval, set `MCP_OAUTH_INCOME_REPORT_CLIENT_ID` to the verified private v3 client ID and enable `MCP_OAUTH_INCOME_REPORT_ENABLED=true`. Keep the configured default and base scopes teaching-only.
3. In the private connection, request “сделай инфографику по моим доходам в ESL” and follow the authorization challenge. Review the named workspace and active-learner scope. The Default workspace owner personally checks the income-report consent box and authorizes access. Existing teaching and student-billing grants cannot authorize this read. On reconnect, ChatGPT can carry forward the existing billing or transcript scope. The consent screen lists those scopes separately and asks the owner to confirm them before creating the new grant.
4. Ask for one month and verify the scope note, currency totals, and separation between receipts and credit coverage. To stop the pilot, turn off the flag and revoke or disconnect the pilot grant through the normal OAuth path. Switching off the flag rejects existing pilot credentials. Rolling back to v25.10.1 also rejects grants that combined income reporting with billing or transcript access. The older connections retain their own grants.
