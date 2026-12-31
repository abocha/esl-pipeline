# Speech-Planner Evaluation

The [evaluation CLI](../../packages/batch-backend/src/tools/eval-speech-planner.ts) rejects live mode after ESL-41. The Gemini comparison is a historical offline fixture, independent of [current generation](../reference/GENERATION_PROVIDER_POLICY.md) and [TTS](../reference/TTS_SPEECH_PERFORMANCE_SYSTEM.md). Do not use its model identifiers to configure production.

Artifacts are local under `tmp/speech-planner-eval/` and are ignored by Git. They can contain raw
planner output, rendered synthetic text, provider request IDs, audio, and a blind-review key. Never
commit them, credentials, environment dumps, a private fixture, or raw private learner text.

## Offline and Dry Runs

Run the production parser, validator, renderer, metrics, and report writer against checked-in raw
outputs without constructing Gemini, Inworld, Postgres, or a budget repository:

```powershell
pnpm eval:speech-planner -- --offline-output-fixtures=packages/batch-backend/fixtures/speech-planner-eval/planner-outputs-v1.json
```

Inspect the fixed public matrix without provider calls:

```powershell
pnpm eval:speech-planner -- --models=gemini-3.1-flash-lite,gemini-3.5-flash-lite --prompts=speech-performance-v1-restrained-natural,speech-performance-v2-inworld-tts2 --repetitions=3
```

## Interpretation and Closeout

Use `summary.json` and `summary.md` to distinguish raw parse validity from identity fallback and to
compare hard failures, warnings, latency, returned model identity, and estimated cost. Warning
breakdowns are evaluator-only comparative evidence by fixture, field pair, and model/prompt cell;
the harness deduplicates the same semantic warning across raw-candidate and validated analysis. Cost is
available only when input, visible candidate output, and thinking-token counts are all present; the
formula prices candidate plus thinking tokens at the output rate from the versioned snapshot. When
Google omits a thinking count, the report preserves known input/output components and names the
missing field rather than inferring zero or presenting an exact total.

Reject authored-word changes, unsupported controls and unsafe rendering. Keep silent identity fallback distinct from a valid plan. Compare warnings by fixture and field, including excessive cues and mismatched voice or style. Cost, latency and blind listening are separate evidence. Dry or incomplete results cannot establish a preferred voice, model or production default.
