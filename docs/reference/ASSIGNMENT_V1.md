# AssignmentV1 durable authority and native execution

## Generation boundary

[The contract](../../packages/contracts/src/assignment-v1.ts) owns the read schema, fresh validator, provider projection and response identity. Match it against the [shipped first line](../../packages/batch-backend/prompt-assets/templates/hw_prompt_assignment_v1.md) and [backend cases](../../packages/batch-backend/tests/application.assignment-v1.test.ts). The v11 generation pin is independent of read schema and serialization version 1. Prompt compatibility version 3.0.0 requires package recreation.

The backend preserves source ownership checks before generation. Fresh packages must select the
active `hw_prompt_assignment_v1.md` revision with the exact first-line declaration
`Assignment output contract: assignment_v1_generation_v11`. The envelope retains the read-format
discriminator `promptVersion: assignment_v1` and pins
the full strict schema and trusted validation context (canonical student display text, known input
kind and exact URLs supplied in notes/transcript). Revision ID/hash and existing profile, memory,
student and source lineage remain unchanged. An unsupported package returns
`PROMPT_PACKAGE_OUTPUT_CONTRACT_UNSUPPORTED`, instructing the tutor to activate the structured
template and recreate the package. Historical snapshots are never rewritten.

[Homework admission](GENERATION_PROVIDER_POLICY.md) rejects unsupported direct targets before dispatch. [Web generation](../../packages/batch-backend/src/transport/extended-routes/homework-routes.ts) pins the global choice and ignores client model hints.

Requests use Responses `text.format.json_schema` with `strict: true`, medium reasoning
and medium verbosity, separate instructions/source input, existing timeout and output/budget limits.
There is one physical request and no serialization repair or provider/model fallback.

Only a completed response with exactly one completed assistant message, expected output text and
no refusal is admitted. JSON must parse directly; wrappers, fences, brace salvage, incomplete and
failed responses are rejected. Incomplete reasons remain actionable. Returned usage is recorded
under the existing safety-mode policy before local validation, including rejected completed output;
failure objects retain request ID, usage and finish reason. Local validation closes object shape,
nonblank content, speaker uniqueness/cardinality/references/use, known source type, complete pairs,
safe supplied URLs and pronunciation payload/chunk/stress consistency. It does not prove pedagogy
or authentic-source fidelity. Length/item-count guidance stays advisory; pronunciation and optional
recording/submission stay optional.

### Required sections in the provider schema (ESL-174)

Fresh v11 declares in the strict provider schema the nonempty lists that domain admission always
requires: `mission.keyLanguage`, `toolkit.grammar`, `toolkit.vocabulary`, `practice` and each part's
`items`, study-text `speakers` and `turns`, and the payload list of each pronunciation mode. They
carry `minItems: 1`, as do each rhythm drill's `chunks` and each sentence-stress drill's
`stressedWords`. `outputTask.sampleResponse` carries `minLength: 1`. Under v10 the model could
return a completed, schema-valid response with these sections empty, which admission then rejected
after the tokens were spent. The template now names this required content and applies economy to how
much is written, not whether it is written.

The schema cannot judge usefulness, so the domain validator still rejects blank text and still owns
every cross-field rule. Runtime reads and the editor keep their existing shape and domain messages.
A rejected draft logs `generation_draft_failed` with the request ID, prompt package, provider
response ID, usage and validation codes/paths, without lesson text. The provider response ID matches
`homework_generations.response_id`. The API reports it as `generation_output_unusable`, never as a
provider rejection.

Coordinate the v11 cutover with an admin. Bootstrap preserves an existing active v10 revision.
Record the previous revision for rollback and pause new generation requests while switching
versions. Once all serving backends run v11, use **Import & activate** or **Activate shipped**
in Administration > Prompts for `hw_prompt_assignment_v1.md` as described in the
[bootstrap runbook](../operations/prompt-gallery-bootstrap.md). Verify the active revision matches
the shipped hash and v11 marker, then create a fresh synthetic package before reopening generation.
Recreate pending v10 packages that still need generation. A stale marker or pinned schema fails
before provider execution. If rolling back to v10, restore its matching active revision too.

### Study-text audio delivery (ESL-105)

Since v9, fresh drafts include `input.studyText.deliveryDirection`, a nullable, provider-neutral note of
up to 400 characters about how to read the study text. The assignment writer uses the learning
goal and scene to choose pace, phrasing and tone. The tutor can edit or clear the direction in
the assignment editor. In Gemini study-text synthesis it becomes `speechMetadata.style`, shared
across dialogue turns. It stays out of the transcript and learner HTML. Earlier assignments
can be read and edited without adding the field.

### Pronunciation audio delivery

Since v10, fresh assignments with a pronunciation section require a provider-neutral `deliveryDirection`
of up to 400 characters for each recording. The section directs the shadow or natural sentence.
Each shadow word, each side of a minimal pair, each connected-speech line and each drill directs
its own clip. Minimal pairs have no primary sentence. Older assignments retain their exact
stored shape and can synthesize clips without directions. Directions stay out of learner HTML.

### Learner handout convention and authored emoji (ESL-32)

Fresh generation requires `metadata.icon`: one suitable LLM-authored emoji. The strict provider
schema requires the nonempty string; post-provider admission checks a bounded emoji sequence,
including ZWJ families, modifiers, flags and keycaps. Runtime reads permit absence without adding
fields. The hero and initial/resumed publication/share metadata retain the authored icon, with 🎧
as the display fallback. The hero is the exception to colored Lucide icons for static handout headings
and semantic roles. Rendering does not change authored metadata or lesson text.
There is no backfill, historical upgrade, rewrite or republication.

Content fields remain strings. Paired single backticks mark nonempty, single-line linguistic
fragments: `will`, `-s`, or `subject + will + base verb`. The renderer escapes both ordinary and
highlighted text; unmatched delimiters remain literal. Only this convention is interpreted, not
Markdown, HTML, links or code blocks. Highlights wrap, retain expression bold/example italic,
and apply to learner content and answer copies. Machine IDs, enum values, URLs, speaker identity
and media bindings are excluded. Generation authors selective cues without revealing the choice
being tested. Practice titles are descriptive and unnumbered; rendering removes a bounded existing
numeric prefix and supplies one part number. For each practice part the template ends `instructions` with a separate
`0. Example: <prompt> → <completed response>` line. The handout places this English example at
the start of the exercise list. Independent items and their answer key start at 1. Earlier parts
without the example line render as originally authored. Canonical values stay exact. Derived study speech and
pronunciation projections remove paired delimiters; chunk reconstruction and lexical checks compare
the derived text without mutating stored strings.

The [shared handout](../../packages/learner-handout/README.md) owns preview and publication. Keep learning benefit in learner rationale. Diagnosis, source evidence, selection reasoning and follow-up stay private. Never expose legacy ambiguous rationale, teacher content or delivery instructions even in hidden or serialized learner output. Preserve numbering when a section is omitted. Check the entire emitted document including upload copies.

### Fresh teaching policy and support language (ESL-27)

Apply [pedagogy](HOMEWORK_PEDAGOGY_AND_TEMPLATE_SPEC.md) to a transferable lesson goal. A transcript supplies evidence, not a mandate to reproduce mistakes or all topics. Validate teaching quality [separately](../operations/assignment-quality-evaluation.md). Choose instruction language in this order

1. Current assignment tutor guidance in `TEACHER_NOTES`.
2. Durable learner preference in `FOUNDATIONAL_PROFILE` (including Study Preferences) or an
   explicit durable preference in `STUDENT_MEMORY_SNAPSHOT`.
3. Strong learner-level evidence in `LATEST_TRANSCRIPT` or `RECENT_LESSON_MEMORY`, especially A1/A2.
4. English default.

A Russian-speaking teacher, incidental Russian text or beginner level alone does not identify
Russian support. Russian may scaffold instructions, explanations, meaning distinctions and glosses;
target phrases, English examples/patterns, study text, practice language, answers and sample response
remain English. Avoid translating independent learner targets or duplicating everything bilingually.

ESL-30 tightens the same generation policy without changing shape: controlled-practice cues may
establish context, time frame and meaning but cannot supply the tested auxiliary/construction,
near-complete answer frame or adjacent wording that resolves the choice. Beginner scaffolding
remains clear and useful. Mission grammar self-checks explicitly apply to the intended construction;
a present-continuous check for `be + verb-ing` does not generalize to every `-ing` sentence.
Form-block labels are short identifying names; formulas belong in `pattern`, sentences in `examples`.
The ESL-31 bounded repair makes the practice field-language convention explicit:
`practice[].items[].prompt` is entirely English, including situation/direction text, bare lexical
cues and English excerpts used for error repair. Support-language directions belong in
`practice[].instructions`, and support-language explanations in `practice[].items[].explanation`.
Keep context simple and understandable without supplying the grammatical form being tested.

Mark target English separately in preview, exercise and answer key. Retain English fallback for older documents without language metadata.

### Structured mission composition (ESL-25)

Keep a single concise task separate from preparation, requirements, delivery and self-check. Keep submission and recording optional unless requested. Omit empty roles from presentation. Never merge a partial set of structured fields into a legacy object.

### Structured grammar composition (ESL-26)

Keep patterns with worked examples. Use paired comparisons only for meaningful contrasts. Avoid duplicate examples, usage and manufactured quotas. Preserve legacy and structured items in the same historical document without normalizing them. Fresh items require the full structured form.

## Durable authority and historical compatibility

[Canonical serialization](../../packages/contracts/src/assignment-artifact.ts) sorts object keys and preserves arrays and exact string content. Hash canonical UTF-8 bytes. JSON formatting and display text carry no authority. Use the read validator for frozen revisions and the fresh validator after generation. Preserve complete older shapes without filling absent fields or accepting hybrids.

The current fresh-format editor (ESL-83) is a workbook surface in step 4. Incomplete local fields
stay visible with field/domain errors; only validated objects cross durable autosave. Invalid
buffers cannot preview, confirm, correct or publish and have no durable storage. Reload loads the
latest valid object. Existing working-version CAS, source authority, confirmation and lineage remain.
Historical rows explicitly use `format: markdown`.

Keep speaker references, input kind, study-text type and pronunciation mode fixed. Restrict URLs to supplied sources. [Confirmation and correction](../design/CANONICAL_ASSIGNMENT_STATE.md) freeze format, schema, serialization, working version, URI and hash. Later edits cannot affect that job. Replay corrections against the exact saved artifact. Ordinary republish remains memory-neutral. Typed memory hashes `assignment_v1:1:<canonical artifact hash>` with SHA-256 and follows publication sequence.

## Native execution (ESL-6 / Slice 3)

Frozen, integrity-checked AssignmentV1 is passed directly to the orchestrator with its pinned
validation context. It never creates a temporary Markdown file, parses PMD, inserts textual audio
links or routes through Markdown HTML rendering. `md` remains the stable manifest locator for
existing storage/jobs; for typed jobs it is a virtual path, not an editable or materialized source.
Typed `mdStorageUri` refers to frozen JSON. Historical jobs without `assignmentArtifact` are
read-only. Their original bytes and already-produced outputs remain available under normal retention.

Shared study/pronunciation domain types belong to `contracts`; PMD has been deleted. Typed speaker labels, profiles, ordered segment IDs, provider/model selection, cast,
speech-plan provenance and audio hashing keep the established identities. Typed speech is plain
text, so literal punctuation is not stripped as Markdown. The enhancer receives deterministic
JSON containing the complete assignment; authored segments remain immutable. All six pronunciation
modes use deterministic ordinal clip IDs and item-index/side associations, with existing primary,
chunk, upload replacement and unselected-family reuse semantics.

New typed Create/approval, correction/retry and rerun jobs pin renderer version 3. Worker execution
admits v3 only. Both native manifest producers record v3; publication readback uses the stored job
renderer when manifest publication metadata is absent, so v3 cannot fall back to v1. Native manifests
retain schema 6, canonical `assignmentHash`, and publication schema 1 (title, icon and nullable
study/main-pronunciation URLs). `mdHash` equals the canonical AssignmentV1 hash. Native reruns require
a durable schema-6 manifest; missing-manifest reconstruction and legacy recovery remain retired.

Migration 0065 expands database admission to v3 without rewriting historical migrations, job/artifact
identity or test artifacts. The frozen-identity trigger remains unchanged. Runtime compatibility is
incompatible because previous executors cannot execute renderer 3. Assignment schema/serialization
version 1, publication schema 1 and manifest schema 6 are unchanged. ESL-20's frozen snapshot/hash
remains authoritative. HTML artifact hashing still uses SHA-256 of UTF-8 `html-v1:` plus exact emitted
HTML bytes and the existing default hash-derived key; renderer v3 does not version that namespace.

Learner-handout ships React runtime dependencies and CSS/playback assets beside its compiled module.
Orchestrator keeps html-publisher external to its bundle to preserve asset lookup. Compiled package
checks render through built html-publisher in plain Node without Vite, DOM, network or clock inputs.

## Legacy retirement (ESL-7 / Slice 4)

Retain historical bytes and existing static outputs under their retention policy. No autosave, conversion, regeneration, correction, retry, rerun or legacy execution. The reader must never promote Markdown or projected text to editable authority.

## Later authorized rollout and rollback

Repository tests are offline evidence. No production activation or paid call is established here.
Use the [prompt bootstrap runbook](../operations/prompt-gallery-bootstrap.md) and
[deployment procedure](../backend-frontend/DEPLOYMENT.md) under separate authorization.

1. Capture the current code/image, effective assignment target and template selection, active
   template revision/hash, and saved/pending workflow state. Retain the old code/env/revision for rollback.
2. Avoid mixed old/new generation dispatch during cutover. Deploy schema/executor/template support
   together and set `PROMPT_TEMPLATE_PATH` to the shipped structured template. The new runtime
   intentionally rejects old generation packages while saved drafts remain usable.
3. Inspect the bootstrap dry-run. For deliberate review before activation, use the administration
   import operation to create/reuse a draft and record its ID/hash separately from the active revision.
   Bootstrap auto-activates a new asset with no active revision and retires absent old assets; do not
   mistake a full bootstrap apply for a draft-only import. Review, explicitly activate the structured
   revision and verify selection/default through the prompt control plane. Old generation choices
   are excluded in the new source; historical SQL revisions/hashes remain retained.
4. Recreate prompt packages, verify their pinned schema/revision and the effective global homework model and settings.
   A separately authorized synthetic paid smoke must verify the submitted provider schema and
   completion/refusal/truncation behavior. Inspect representative handout/audio previews, including
   each supported mode's existing audio capability, before claiming runtime activation.
5. Before typed writes, retain a paired database/object backup and compatible image/template/env
   state. Migrations 0062 and 0063 declare previous-image recovery incompatible, so the deployment
   planner blocks image-only rollback and requires quiescence. Prefer forward repair with typed-capable
   readers while preserving JSON/history. Returning to a pre-Slice-2 image requires the paired
   pre-write restore; it loses later writes and requires separate operator authorization. Never
   relabel JSON as Markdown, drop references or substitute PMD as editable authority. Existing
   historical Markdown stays read-only; never restore legacy execution as a compatibility fallback.

### Cutover and rollback boundary

Migration 0064 is a separately authorized deployment prerequisite, not a live action performed by
local implementation. Stop and quiesce old API/executors/queue consumers before applying it. Resolve
running legacy jobs, remotely submitted legacy homework Batch work, and historical profile-enrichment
provider reservations before migration; the migration refuses unquiesced work. Cancellation is
asynchronous: OpenAI `cancelling` maps to persisted `in_progress`, not `cancelled`. Refresh every
remotely submitted legacy homework run with the updated Batch tool's `status` or `poll` action before
cutover, including existing `cancelled` and `reconciled` rows. The tool records the actual remote status,
Batch identity and observation time in `operator_audit.remoteStatusConfirmation`, retaining other audit
fields. Migration 0064 requires matching terminal remote evidence; old persisted state alone is
insufficient. These separately authorized status polls inspect provider state and do not regenerate
or reconcile historical homework. See [the Batch operations contract](../operations/student-memory-replay-backfill.md#disabled-openai-batch-replay). Retain paired SQL/object backups and immutable prior image IDs.
The migration terminalizes queued/approval legacy jobs, pending legacy memory/Batch execution, and
historical initial-profile enrichment in `waiting_evidence`, `queued` or `result_ready`. Historical
`submitting` or `uncertain` enrichment requires separately verified quiescence and resolution before
migration; never manufacture a completed provider outcome. Admission, recovery, dispatch and profile
publication use the same historical-session predicate. Frozen operations retain generation input,
validated results, hashes and provenance while executable reopening is rejected.

Do not run mixed old/new executors. Reconcile/delete obsolete legacy queue deliveries through normal
queue operations after SQL terminalization; new workers also reject retained legacy deliveries before
processing. Preserve static output routes and object retention. Use forward repair with typed-capable
readers for rollback; image-only rollback to an executor that can revive Markdown is incompatible.
Any paired restore is separately authorized and must account for post-cutover writes.
