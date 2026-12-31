# Student Memory Extraction Schema Spec

Use the executable schemas for [lesson](../../packages/batch-backend/src/application/lesson-memory-content-schema.ts), [homework](../../packages/batch-backend/src/application/homework-memory-content-schema.ts) and [snapshot](../../packages/batch-backend/src/application/student-memory-snapshot-content-schema.ts). The backend supplies identity, ownership, timestamps, source lineage, provider, model, status and supersession. Never trust model-generated provenance.

## Locked Decisions

1. Canonical LLM extraction returns semantic content objects only, not full persisted artifact rows.
2. All top-level keys in every extraction object are required.
3. Arrays default to `[]` when no reliable items are found.
4. `null` is used only for singleton nested fields where “unknown / not reliably derivable” is
   semantically different from “empty collection”.
5. Top-level objects and nested objects should be treated as closed (`additionalProperties: false`)
   where provider support allows.
6. Uncertainty belongs inside the schema through confidence, evidence, and omission-safe arrays, not
   through malformed output or missing top-level keys.
7. If a required singleton field cannot be generated reliably, the run should fail validation or be
   retried rather than accepting filler text.
8. Version 1 keeps schemas structurally strict but does not hard-cap every list at the schema level;
   compactness is primarily enforced by prompts and business validation.

## Backend-Enriched Fields

### Chronology and Read Semantics

`generatedAt` is the artifact extraction timestamp. It is never a lesson occurrence date.
Lesson-memory reads derive chronology through the verified confirmed source's assignment session,
constrained to the same student, and its linked `student_lessons` row. Only `completed` lessons
provide a reliable `starts_at`; scheduled, canceled, no-show, missing and foreign-student links leave
the occurrence date unknown. No extraction schema or public DTO field is added for this derivation.

Recent verified lesson reads and candidate source selection order by the completed occurrence
timestamp when present, otherwise extraction time. Extraction time, creation time and ID resolve
ties deterministically. Unlinked histories keep their extraction fallback order without rewriting
stored artifacts. Existing candidate API fields `sourceLessonId` and `sourceLessonStartedAt` carry
known lineage and occurrence time; an unknown occurrence remains null. New candidate provenance
records `sourceLessonGeneratedAt` and `sourceLessonChronology` as
`completed_lesson_started_at` or `memory_generated_at_fallback`. The Learning page labels the latter
as extraction time with an unknown lesson date. Older stored candidates are not retroactively dated.

## Nullability and Empty-Collection Rules

Version 1 defaults:

1. top-level arrays use `[]`
2. top-level singleton fields are required and non-null
3. nullable fields are used only for nested singleton context where unknown is legitimate
4. do not substitute placeholder strings such as `unknown`, `n/a`, or `not available`

## Output Hygiene Rules

The model should be instructed to:

1. return JSON only
2. omit markdown fences
3. keep strings concise and information-dense
4. avoid duplicating the same idea across multiple arrays
5. prefer omission of weak evidence over low-confidence overclaiming

## Validation Rules

Quality review must also flag the following defects. Schema validation alone cannot prove semantic quality or authorize an automatic paid retry.

1. required top-level fields are empty placeholders
2. enums contain out-of-contract values
3. evidence objects are malformed
4. item arrays are stuffed with duplicates or obvious noise
5. transcript corruption is represented as learner error without confidence-aware handling

Change executable schemas, validators, persistence contracts, prompts and focused cases together. See [capability policy](STUDENT_MEMORY_EXTRACTION_CAPABILITY_POLICY.md) and [replay](../operations/student-memory-replay-backfill.md).
