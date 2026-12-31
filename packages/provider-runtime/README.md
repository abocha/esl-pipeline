# @esl-pipeline/provider-runtime

[Exports](src/index.ts) classify failures and expose retry hints and ladder helpers. These utilities confer no permission to switch a frozen workload. Follow [generation policy](../../docs/reference/GENERATION_PROVIDER_POLICY.md) and the [backend](../batch-backend/README.md) for admission, retries and budgets.

## Validation

```bash
pnpm --filter @esl-pipeline/provider-runtime build
pnpm --filter @esl-pipeline/provider-runtime test
```
