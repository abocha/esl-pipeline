import { z } from 'zod';

import { assignmentPlainText } from './assignment-inline.js';

export const ASSIGNMENT_RESPONSE_SCHEMA_NAME = 'assignment_v1_generation_v11';
export const ASSIGNMENT_TEMPLATE_ID = 'hw_prompt_assignment_v1.md';
export const ASSIGNMENT_TEMPLATE_CONTRACT = `Assignment output contract: ${ASSIGNMENT_RESPONSE_SCHEMA_NAME}`;
export const ASSIGNMENT_DELIVERY_DIRECTION_MAX_LENGTH = 400;

const text = z.string();
const optionalText = text.nullable();
const texts = z.array(text);
const questionAnswer = z.strictObject({ prompt: text, answer: text, explanation: optionalText });

function pronunciationSchema<D extends z.ZodString | z.ZodOptional<z.ZodNullable<z.ZodString>>>(
  deliveryDirection: D,
  minPayloadItems = 0,
) {
  const word = z.strictObject({ text, transcription: optionalText, deliveryDirection });
  const pronunciationCommon = { target: text, focus: text, action: text, deliverable: text };
  return z.union([
    z.strictObject({
      ...pronunciationCommon,
      mode: z.literal('shadow_sentence'),
      deliveryDirection,
      words: z.array(word).min(minPayloadItems),
      shadowSentence: text,
    }),
    z.strictObject({
      ...pronunciationCommon,
      mode: z.literal('minimal_pair'),
      pairs: z.array(z.strictObject({ left: word, right: word })).min(minPayloadItems),
    }),
    z.strictObject({
      ...pronunciationCommon,
      mode: z.literal('connected_speech'),
      deliveryDirection,
      lines: z
        .array(z.strictObject({ careful: text, spoken: text, deliveryDirection }))
        .min(minPayloadItems),
      naturalSentence: text,
    }),
    ...(['intonation', 'rhythm_chunking', 'sentence_stress'] as const).map((mode) =>
      z.strictObject({
        ...pronunciationCommon,
        mode: z.literal(mode),
        deliveryDirection,
        drills: z
          .array(
            z.strictObject({
              text,
              transcription: optionalText,
              deliveryDirection,
              chunks: minPayloadItems > 0 && mode === 'rhythm_chunking' ? texts.min(1) : texts,
              stressedWords:
                minPayloadItems > 0 && mode === 'sentence_stress' ? texts.min(1) : texts,
            }),
          )
          .min(minPayloadItems),
        naturalSentence: text,
        contourCue: optionalText,
      }),
    ),
  ]);
}

const legacyOutputTask = z.strictObject({
  task: text,
  extension: optionalText,
  sampleResponse: text,
});
const structuredOutputTask = z.strictObject({
  task: text,
  preparation: texts,
  requirements: texts,
  delivery: optionalText,
  selfCheck: texts,
  extension: optionalText,
  sampleResponse: text,
});

const grammarFields = {
  name: text,
  explanation: text,
  examples: texts,
  uses: z.array(z.strictObject({ label: text, example: text })),
  traps: z.array(z.strictObject({ original: text, improved: text, explanation: text })),
};
const legacyGrammar = z.strictObject({ ...grammarFields, form: optionalText });
const structuredGrammar = z.strictObject({
  ...grammarFields,
  formBlocks: z
    .array(z.strictObject({ label: text, pattern: text, examples: texts.min(1) }))
    .min(1),
  comparisons: z.array(
    z.strictObject({
      label: text,
      alternatives: z
        .array(z.strictObject({ label: text, example: text, explanation: text }))
        .length(2),
    }),
  ),
});

// Conventional language tags for authored support text, e.g. en, ru, pt-BR.
const instructionLanguage = z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/);
const metadata = z.strictObject({
  title: text,
  icon: text.optional(),
  student: text,
  level: text,
  topic: text,
  instructionLanguage: instructionLanguage.optional(),
});

// Metadata, rationale and mission read forms evolve independently, without rewriting older objects.
const assignmentFields = {
  schemaVersion: z.literal(1),
  metadata,
  mission: z.strictObject({ goal: text, keyLanguage: texts }),
  input: z.strictObject({
    kind: z.enum(['generate', 'authentic']),
    source: z.strictObject({ title: optionalText, attribution: optionalText, url: optionalText }),
    media: z.array(z.strictObject({ kind: z.enum(['audio', 'video']), url: text })),
    studyText: z.strictObject({
      type: z.enum(['monologue', 'dialogue']),
      deliveryDirection: optionalText.optional(),
      speakers: z.array(
        z.strictObject({
          id: text,
          displayName: text,
          role: text,
          persona: optionalText,
          voiceDirection: optionalText,
          gender: z.enum(['male', 'female', 'neutral']),
          age: z
            .enum(['child', 'teen', 'young', 'adult', 'middle_aged', 'senior', 'universal'])
            .nullable(),
          accent: optionalText,
        }),
      ),
      turns: z.array(z.strictObject({ speakerId: text, text })),
    }),
    comprehension: z.array(questionAnswer),
  }),
  toolkit: z.strictObject({
    grammar: z.array(z.union([legacyGrammar, structuredGrammar])),
    vocabulary: z.array(z.strictObject({ expression: text, meaning: text, example: text })),
  }),
  practice: z.array(
    z.strictObject({
      title: optionalText,
      instructions: optionalText,
      items: z.array(questionAnswer),
    }),
  ),
  pronunciation: pronunciationSchema(optionalText.optional()).nullable(),
  outputTask: z.union([legacyOutputTask, structuredOutputTask]),
  teacherFollowUp: z.strictObject({ warmUp: text, correctionFocus: text }),
};

export const LegacyAssignmentV1Schema = z.strictObject({ ...assignmentFields, rationale: text });
const learnerRationaleAssignment = z.strictObject({
  ...assignmentFields,
  learnerRationale: text,
  teacherRationale: optionalText,
});
export const EditableAssignmentV1Schema = learnerRationaleAssignment.extend({
  metadata: metadata.extend({ instructionLanguage, icon: text.min(1) }),
  outputTask: structuredOutputTask,
  toolkit: assignmentFields.toolkit.extend({ grammar: z.array(structuredGrammar) }),
});
const { studyText } = assignmentFields.input.shape;
const practicePart = assignmentFields.practice.element;
// Lists the domain validator always requires carry minItems, so the provider cannot complete
// a paid response that admission is certain to reject. Reads and the editor keep domain errors.
export const FreshAssignmentV1Schema = EditableAssignmentV1Schema.extend({
  mission: assignmentFields.mission.extend({ keyLanguage: texts.min(1) }),
  input: assignmentFields.input.extend({
    studyText: studyText.extend({
      deliveryDirection: optionalText,
      speakers: studyText.shape.speakers.min(1),
      turns: studyText.shape.turns.min(1),
    }),
  }),
  toolkit: z.strictObject({
    grammar: z.array(structuredGrammar).min(1),
    vocabulary: assignmentFields.toolkit.shape.vocabulary.min(1),
  }),
  practice: z.array(practicePart.extend({ items: practicePart.shape.items.min(1) })).min(1),
  pronunciation: pronunciationSchema(text, 1).nullable(),
  outputTask: structuredOutputTask.extend({ sampleResponse: text.min(1) }),
});
/** Durable runtime/read admission, without normalization or inserted defaults. */
export const AssignmentV1Schema = z.union([LegacyAssignmentV1Schema, learnerRationaleAssignment]);

export type AssignmentV1 = z.infer<typeof AssignmentV1Schema>;
export type EditableAssignmentV1 = z.infer<typeof EditableAssignmentV1Schema>;
export type FreshAssignmentV1 = z.infer<typeof FreshAssignmentV1Schema>;
export type AssignmentGrammar = AssignmentV1['toolkit']['grammar'][number];
export type StructuredAssignmentGrammar = z.infer<typeof structuredGrammar>;
export type AssignmentSpeaker = AssignmentV1['input']['studyText']['speakers'][number];
export type AssignmentPronunciation = NonNullable<AssignmentV1['pronunciation']>;

// Fresh generation projects only the new shape, never the legacy read alternative.
const { $schema: _dialect, ...providerSchema } = z.toJSONSchema(FreshAssignmentV1Schema);
export const ASSIGNMENT_RESPONSE_SCHEMA = {
  name: ASSIGNMENT_RESPONSE_SCHEMA_NAME,
  description:
    'One complete ESL homework assignment with authored emoji and string content using selective paired-backtick linguistic highlights.',
  schema: providerSchema as Record<string, unknown>,
  strict: true,
} as const;

export interface AssignmentValidationContext {
  studentName?: string;
  inputKind?: 'generate' | 'authentic';
  /** Exact supplied URLs, never model-invented links. An absent list admits none. */
  suppliedUrls?: readonly string[];
}

const LEXICAL_WORD_PATTERN = /[\p{L}\p{M}\p{N}]+(?:['’‐‑-][\p{L}\p{M}\p{N}]+)*/gu;

function lexicalWords(value: string): string[] {
  return (
    assignmentPlainText(value)
      .normalize('NFKC')
      .match(LEXICAL_WORD_PATTERN)
      ?.map((word) => word.toLowerCase()) ?? []
  );
}

/** `issues` name codes, paths and fixed rules only, never authored lesson text. */
export class AssignmentValidationError extends Error {
  readonly issues: readonly string[];

  constructor(message: string, issues: readonly string[]) {
    super(message);
    this.name = 'AssignmentValidationError';
    this.issues = [...new Set(issues)];
  }
}

function schemaError(stage: string, error: z.ZodError): AssignmentValidationError {
  const issues = flattenSchemaIssues(error.issues);
  return new AssignmentValidationError(
    `${stage} validation failed: ${issues.map(({ path, message }) => `${path}: ${message}`).join('; ')}`,
    issues.map(({ path, code }) => `${path}: ${code}`),
  );
}

function flattenSchemaIssues(
  issues: readonly z.core.$ZodIssue[],
  parent: readonly PropertyKey[] = [],
): Array<{ path: string; code: string; message: string }> {
  return issues.flatMap((issue) => {
    const path = [...parent, ...issue.path];
    return issue.code === 'invalid_union'
      ? issue.errors.flatMap((branch) => flattenSchemaIssues(branch, path))
      : [{ path: path.join('.'), code: issue.code, message: issue.message }];
  });
}

export function validateAssignmentV1(
  output: unknown,
  context: AssignmentValidationContext = {},
): AssignmentV1 {
  const parsed = AssignmentV1Schema.safeParse(output);
  if (!parsed.success) throw schemaError('AssignmentV1 schema', parsed.error);
  return validateAssignmentDomain(parsed.data, context);
}

/** Application-side post-provider admission must not use the backward-compatible read union. */
export function validateFreshAssignmentV1(
  output: unknown,
  context: AssignmentValidationContext = {},
): FreshAssignmentV1 {
  const parsed = FreshAssignmentV1Schema.safeParse(output);
  if (!parsed.success) throw schemaError('AssignmentV1 fresh-generation schema', parsed.error);
  return validateAssignmentDomain(parsed.data, context);
}

function validateAssignmentDomain<T extends AssignmentV1>(
  assignment: T,
  context: AssignmentValidationContext,
): T {
  const errors: string[] = [];
  function meaningful(value: unknown, path: string): void {
    if (
      path.endsWith('.deliveryDirection') &&
      typeof value === 'string' &&
      value.length > ASSIGNMENT_DELIVERY_DIRECTION_MAX_LENGTH
    )
      errors.push(
        `${path} must be ${ASSIGNMENT_DELIVERY_DIRECTION_MAX_LENGTH} characters or fewer`,
      );
    if (typeof value === 'string' && !value.trim())
      errors.push(`${path} must contain meaningful text`);
    else if (Array.isArray(value))
      value.forEach((item, i) => {
        meaningful(item, `${path}[${i}]`);
      });
    else if (value && typeof value === 'object')
      Object.entries(value).forEach(([key, item]) => {
        meaningful(item, `${path}.${key}`);
      });
  }
  meaningful(assignment, 'assignment');
  // Bounded emoji admission, including ZWJ families, flags, modifiers and keycaps.
  // This is post-provider validation: no unsupported JSON Schema emoji pattern.
  if (
    assignment.metadata.icon !== undefined &&
    ([...assignment.metadata.icon].length > 32 ||
      !/^(?:\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*(?:\u200D\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*)*|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)$/u.test(
        assignment.metadata.icon,
      ))
  )
    errors.push('metadata.icon must be one nonempty emoji');
  if (context.studentName && assignment.metadata.student !== context.studentName)
    errors.push('metadata.student must match the canonical student display name');
  if (context.inputKind && assignment.input.kind !== context.inputKind)
    errors.push('input.kind does not match the supplied source type');
  const { speakers, turns, type } = assignment.input.studyText;
  const ids = new Set(speakers.map((speaker) => speaker.id));
  if (ids.size !== speakers.length) errors.push('studyText speaker IDs must be unique');
  if (type === 'monologue' ? speakers.length !== 1 : speakers.length < 2 || speakers.length > 4)
    errors.push('studyText speaker count does not match its type');
  for (const turn of turns)
    if (!ids.has(turn.speakerId)) errors.push('studyText turn references an undeclared speaker');
  for (const id of ids)
    if (!turns.some((turn) => turn.speakerId === id))
      errors.push('studyText has an unused speaker');
  // Length/count recommendations remain advisory; a real study text must exist.
  if (!turns.length) errors.push('studyText requires at least one turn or paragraph');
  for (const [label, items] of Object.entries({
    keyLanguage: assignment.mission.keyLanguage,
    grammar: assignment.toolkit.grammar,
    vocabulary: assignment.toolkit.vocabulary,
    practice: assignment.practice,
  })) {
    if (!items.length) errors.push(`${label} must not be empty`);
  }
  for (const part of assignment.practice)
    if (!part.items.length) errors.push('practice parts require question/answer pairs');
  for (const url of [
    assignment.input.source.url,
    ...assignment.input.media.map((media) => media.url),
  ]) {
    if (url === null) continue;
    try {
      const parsed = new URL(url);
      if (
        !['http:', 'https:'].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password ||
        /[\s<>"'`\\]/.test(url)
      )
        throw new Error();
      if (!context.suppliedUrls?.includes(url)) throw new Error();
    } catch {
      errors.push('input URLs must be safe HTTP(S) URLs supplied in the source context');
    }
  }
  const p = assignment.pronunciation;
  if (p) {
    const items =
      p.mode === 'shadow_sentence'
        ? p.words
        : p.mode === 'minimal_pair'
          ? p.pairs
          : p.mode === 'connected_speech'
            ? p.lines
            : p.drills;
    if (!items.length) errors.push('pronunciation mode requires a nonempty payload');
    if ('drills' in p)
      for (const item of p.drills) {
        if (
          item.chunks.length &&
          item.chunks.map(assignmentPlainText).join(' ').replace(/\s+/g, ' ').trim() !==
            assignmentPlainText(item.text).replace(/\s+/g, ' ').trim()
        )
          errors.push('pronunciation chunks must reconstruct drill text');
        const drillWords = new Set(lexicalWords(item.text));
        if (
          item.stressedWords.some((word) => {
            const words = lexicalWords(word);
            return words.length !== 1 || !drillWords.has(words[0]!);
          })
        )
          errors.push('pronunciation stressedWords must occur in drill text');
        if (p.mode === 'rhythm_chunking' && !item.chunks.length)
          errors.push('rhythm_chunking requires chunks');
        if (p.mode === 'sentence_stress' && !item.stressedWords.length)
          errors.push('sentence_stress requires stressedWords');
      }
  }
  if (errors.length)
    throw new AssignmentValidationError(
      `AssignmentV1 domain validation failed: ${errors.join('; ')}`,
      errors,
    );
  return assignment;
}
