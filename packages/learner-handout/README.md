# @esl-pipeline/learner-handout

React learner components and the sole deterministic, unhydrated Node document renderer for native
AssignmentV1 preview/publication (renderer 3). **`html-publisher` remains the publication authority**
for renderer identity, HTML artifact hashing, object keys and S3 uploads. Vite is development-only.

## Ownership and component organization

Runtime dependencies are React, React DOM, Lucide icons and `contracts`, which owns the bounded inline-text
convention as well as AssignmentV1 types. The package has no operator frontend, authentication, backend, orchestrator, storage,
upload, provider or TTS dependency. Keeping it separate from `batch-frontend` avoids tutor application
providers/routing. Keeping it separate from `html-publisher` allows presentation to evolve without
inheriting upload or publication-version responsibilities.

`LearnerHandout.tsx` composes the full seven-section surface, with local input/toolkit/practice/answer
components. `Pronunciation.tsx` handles the six existing modes. `primitives.tsx` owns escaped plain
text, fields, native disclosures, audio and safe source links/video. Domain text is escaped; ordinary
inline text uses only paired-backtick linguistic highlights. Formula fields also have the bounded
cue fallback described below. Neither path interprets HTML or general Markdown.
Section 6 renders only new-shape `learnerRationale`. Legacy root `rationale`
is audience-ambiguous, so section 6 is omitted entirely. `teacherRationale` is retained in typed data
and never emitted into learner HTML, including attributes, scripts, comments or serialized data.
Section 7 remains stable; section 8 is removed. `teacherFollowUp` stays typed teacher-only data
and is never emitted, even hidden or serialized.

Authored `metadata.instructionLanguage` sets the language of the static HTML document and shared
React article. English target text and fixed English presentation labels are marked separately;
comprehension questions (including answer-key copies), authored explanations and vocabulary meanings
use the support language. Comprehension answers and controlled-practice prompts/answers remain
explicitly English. This does not translate
the fixed UI labels. Missing metadata falls back to English in static presentation without inserting
fields into older assignments or changing canonical data.

Russian support metadata can accompany older English comprehension questions. For these question
texts only, the renderer uses a bounded heuristic: a Cyrillic character retains the authored Russian
language tag; otherwise the question is tagged English. The same rule applies to answer-key question
copies. Explanations independently inherit the support language and target answers stay English.
This is script-based presentation guidance, not general language detection; mixed text and other
support languages are not classified by this rule.

## Public seam

Use [AssignmentV1](../../docs/reference/ASSIGNMENT_V1.md#generation-boundary) for fresh v11 rules and older read shapes. Pass validated input to `LearnerHandout` or `renderLearnerHandoutDocument` from the server subpath. The publisher supplies media, preview state and optional presentation colors. Prefer structured primary audio to the fallback URL. Bind clips by item index and minimal-pair side, never by word. Keep unavailable controls disabled. Show generating placeholders only in preview.

URLs admit HTTP(S) without credentials and explicit relative paths; protocol-relative paths,
unsafe schemes, control characters and markup delimiters are rejected. Video frames use explicit
YouTube/Vimeo embed hosts; other safe video URLs remain links. Render never infers an origin.
Callers must resolve relative media paths alongside the saved document, or supply absolute URLs.

The Node subpath loads package-owned CSS/behavior bytes using Node filesystem APIs. It imports no
browser entry, Vite module loader or CSS import. Build the package once with
`pnpm --filter @esl-pipeline/learner-handout build`; render each assignment as a content operation.
There is no Vite build per assignment. No clock, timezone conversion, environment URL lookup, network
request, random ID or input mutation is involved. A date is omitted unless explicitly supplied.

## Styles and static behavior

`src/handout.css` is imported by Vite and copied alongside compiled Node JS during the package build.
All its selectors stay within `.learner-handout`, including interaction, mobile and print rules;
embedding the stylesheet must not change tutor controls or the host document. Zero-specificity
`:where(.learner-handout)` boundaries preserve the internal selector ordering. Full-document defaults
live in `src/document.css`, loaded only by the standalone renderer and local fixture shell.
The server inlines that CSS and `src/pronunciation-playback.js` and `src/handout-interactions.js`, producing a standalone document with
no external style/script dependencies. Only trusted package assets use raw HTML insertion; all render
inputs pass through React escaping and URL admission.

`<details>` and audio controls remain native. The small vanilla script handles delegated item-clip
playback, pauses a previous item clip, and reports Play / Playing… / Replay / Retry in the triggering button.
Switching resets the prior control; stale events cannot overwrite current playback state. Vite imports the
same script. Static output has no React bundle, event handlers, hydration or client application.
This establishes current playback only; it does not decide a general client-runtime architecture.

## Local fixture loop

```sh
pnpm --filter @esl-pipeline/learner-handout dev
```

Open `http://127.0.0.1:5174`. Edit a learner component or stylesheet for HMR; assignment data requires
no regeneration. Fixture selectors cover all six modes, pronunciation-null, and available/mixed/
unavailable audio. They reuse the contracts representative assignment and the existing native renderer
test patterns. `public/fixture-tone.wav` is a local 0.5-second 440 Hz test tone, **not pronunciation
speech**. It tests media plumbing without providers. Authentic attribution/video behavior also has
focused tests.

```sh
pnpm --filter @esl-pipeline/learner-handout fixture:static
pnpm --filter @esl-pipeline/learner-handout fixture:serve
```

The first command emits 23 complete documents and the local tone into `out/learner-handout`, through
the compiled Node renderer. Each HTML can be opened directly with its sibling tone file. The optional
second command serves only those fixture files on `http://127.0.0.1:5175`; it uses no Vite and has no
production role. `/` opens `shadow_sentence-mixed.html`. Names are `<mode>-<audio>.html`, including
`none-available.html` and `shadow_sentence-unavailable.html`. `grammar.html` uses the separate compact
structured grammar fixture: present simple vs continuous, two form blocks, one paired routine vs
temporary contrast, distinct time-frame guidance and a missing-be trap.
`polish.html` uses the full ESL-33 lesson in `preview/full-lesson.json`. Vite exposes the same
content through its ESL-33 polish fixture checkbox. All audio remains the local test tone.
The fixture was reconstructed from the retained published HTML artifact
`0516b4c0e63934fcf0f5849ddbe0b08634913ebf935011fa4e2960187cbcf5bb`: all learner-visible strings,
authored cues, six dialogue turns, three form groups, both comparisons, five vocabulary entries,
eleven practice items and their answers, and the full mission/sample are preserved. Speaker IDs,
roles and other hidden speaker metadata are local placeholders; teacher follow-up is a placeholder
and teacher rationale is null. This is a presentation fixture, not recovered canonical source or
generation-policy evidence. Original unmarked bracket hints stay unmarked; separate authored-cue
tests exercise punctuation without backfilling this lesson.

## Focused evidence

```sh
pnpm --filter @esl-pipeline/learner-handout test:unit
pnpm --filter @esl-pipeline/learner-handout typecheck
```

Tests cover the full surface, ESL-21 presentation invariants, all six pronunciation modes/null,
literal hostile text, URL/media safety, unchanged inputs, repeated byte equality, different mocked
clocks, and compiled plain-Node execution with DOM absent, network/clock/random reads prohibited and
three host timezones. The static behavior is exercised without React hydration. The prebuilt test
command expects `build` to have run (as in hosted build/unit lanes).

## Presentation constraints

- Keep authored text intact across the shared React surface and static document. Preserve the authored icon with a display-only fallback, English targets, independently revealable corrections, consolidated answers and stable section numbers. Listen first, then make transcript and source available. Show monologue attribution once and retain each dialogue speaker.
- Present one mission with optional preparation, requirements, delivery and self-check. Pair grammar patterns with examples and keep both alternatives of each comparison together. Wrap long content without page overflow and stack comparisons on narrow screens.
- Keep reveal controls keyboard-operable, with accessible labels and hidden answers excluded from assistive output until reveal. Preserve focus after revealing once. Use one playback owner. Stale audio events cannot replace a later clip's state. Make replay and error recovery available.
- Compare the fixture and emitted document on phone and desktop with missing audio, every pronunciation mode and no pronunciation. Tone playback cannot establish provider quality.

Grammar `pattern`/legacy `form` fields always render as escaped cues, even without authored
backticks. Unmarked clause chunks separate at commas; semicolons and newlines start alternative
rows. Explicitly marked fragments retain their authored boundaries, including internal punctuation.
This transformation is confined to formula presentation and never rewrites canonical strings.
Ordinary inline content still requires explicit backticks; parentheses alone do not imply a cue.
Blue bordered cues are atomic inline boxes: short endings stay together while long formulas wrap.
Directly adjacent parentheses around an explicitly authored cue share its inline group but retain
ordinary text styling. Long grouped cues still wrap; plain parenthetical prose is untouched.
