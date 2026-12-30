import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AssignmentValidationError,
  type FreshAssignmentV1,
  validateAssignmentV1,
  validateFreshAssignmentV1,
} from '@esl-pipeline/contracts';

import { GenerateDraftProviderError, generateDraft } from '../src/application/generate-draft.js';
import { loadConfig } from '../src/config/env.js';
import {
  freshAssignmentFixture,
  openAiAssignmentPayload,
  promptPackageFixture,
} from './assignment-v1.test-harness.js';

afterEach(() => vi.unstubAllGlobals());

const REQUIRED_SECTIONS = [
  'mission.keyLanguage',
  'toolkit.grammar',
  'toolkit.vocabulary',
  'practice',
] as const;

/** Synthetic copy of the ESL-174 shape: completed, well formed, and useless as homework. */
function hollowAssignment(): FreshAssignmentV1 {
  const assignment = freshAssignmentFixture();
  assignment.mission.keyLanguage = [];
  assignment.toolkit = { grammar: [], vocabulary: [] };
  assignment.practice = [];
  return assignment;
}

function generateFrom(assignment: unknown) {
  const fetchMock = vi
    .fn()
    .mockResolvedValue(
      new Response(JSON.stringify(openAiAssignmentPayload(JSON.stringify(assignment)))),
    );
  vi.stubGlobal('fetch', fetchMock);
  const config = loadConfig();
  config.generation.safetyMode = 'off';
  config.generation.providers.openai.apiKey = 'synthetic-key';
  const operation = generateDraft(
    { promptPackageId: 'prompt-1' },
    {
      config,
      promptPackages: {
        getById: vi.fn().mockResolvedValue(promptPackageFixture()),
        isSourceCanonical: async () => true,
      },
    },
  );
  return { fetchMock, operation };
}

async function rejection(operation: Promise<unknown>): Promise<GenerateDraftProviderError> {
  const error = await operation.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof GenerateDraftProviderError)) throw new Error('Expected a rejection');
  return error;
}

describe('required assignment sections (ESL-174)', () => {
  it('sends the provider every nonempty-list rule the domain validator enforces', async () => {
    const { fetchMock, operation } = generateFrom(freshAssignmentFixture());
    await operation;
    const { format } = JSON.parse(fetchMock.mock.calls[0]![1].body).text;
    expect(format.strict).toBe(true);
    const { mission, input, toolkit, practice, pronunciation, outputTask } =
      format.schema.properties;
    const { speakers, turns } = input.properties.studyText.properties;
    for (const list of [
      mission.properties.keyLanguage,
      toolkit.properties.grammar,
      toolkit.properties.vocabulary,
      practice,
      practice.items.properties.items,
      speakers,
      turns,
    ])
      expect(list).toMatchObject({ type: 'array', minItems: 1 });
    expect(outputTask.properties.sampleResponse).toEqual({ type: 'string', minLength: 1 });

    const modes = pronunciation.anyOf[0].anyOf;
    expect(modes).toHaveLength(6);
    for (const { properties } of modes) {
      const payload = properties.words ?? properties.pairs ?? properties.lines ?? properties.drills;
      expect(payload.minItems).toBe(1);
      if (properties.drills) {
        const { chunks, stressedWords } = properties.drills.items.properties;
        const mode = properties.mode.const;
        expect(['intonation', 'rhythm_chunking', 'sentence_stress']).toContain(mode);
        expect(chunks.minItems).toBe(mode === 'rhythm_chunking' ? 1 : undefined);
        expect(stressedWords.minItems).toBe(mode === 'sentence_stress' ? 1 : undefined);
      }
    }
    // Optional teaching lists stay optional, so economy does not turn into filler.
    const grammar = toolkit.properties.grammar.items.properties;
    for (const list of [
      grammar.uses,
      grammar.traps,
      grammar.comparisons,
      outputTask.properties.preparation,
      outputTask.properties.selfCheck,
    ])
      expect(list).not.toHaveProperty('minItems');
  });

  it('drafts a complete response through the real request, parse and admission path', async () => {
    const assignment = freshAssignmentFixture();
    const { fetchMock, operation } = generateFrom(assignment);
    expect(await operation).toMatchObject({ format: 'assignment_v1', assignment });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects the hollow completed response with content-free paths and its usage', async () => {
    const assignment = hollowAssignment();
    assignment.outputTask.sampleResponse = '';
    const { fetchMock, operation } = generateFrom(assignment);
    const error = await rejection(operation);
    expect(error).toMatchObject({
      category: 'generation_output_unusable',
      providerRequestId: 'resp-assignment',
      finishReason: 'completed',
      usage: { totalTokens: 36 },
    });
    expect([...error.validationIssues!].sort()).toEqual(
      [...REQUIRED_SECTIONS, 'outputTask.sampleResponse']
        .map((path) => `${path}: too_small`)
        .sort(),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(REQUIRED_SECTIONS)('rejects a fresh response missing only %s', (section) => {
    const hollow = hollowAssignment();
    const assignment = freshAssignmentFixture();
    if (section === 'mission.keyLanguage') assignment.mission = hollow.mission;
    if (section === 'toolkit.grammar') assignment.toolkit.grammar = [];
    if (section === 'toolkit.vocabulary') assignment.toolkit.vocabulary = [];
    if (section === 'practice') assignment.practice = [];
    expect(() => validateFreshAssignmentV1(assignment)).toThrow(section);
  });

  it('keeps blank text and the read path under the domain validator', async () => {
    const blank = freshAssignmentFixture();
    blank.outputTask.sampleResponse = ' ';
    const { operation } = generateFrom(blank);
    expect((await rejection(operation)).validationIssues).toEqual([
      'assignment.outputTask.sampleResponse must contain meaningful text',
    ]);

    expect(() => validateAssignmentV1(hollowAssignment())).toThrow(
      'keyLanguage must not be empty; grammar must not be empty; vocabulary must not be empty; practice must not be empty',
    );
  });

  it('keeps authored text out of reported issues, including nested union branches', () => {
    const secret = 'PRIVATE LESSON TEXT';
    const assignment = structuredClone(freshAssignmentFixture()) as any;
    assignment.input.kind = secret;
    assignment[secret] = secret;
    assignment.pronunciation.mode = secret;
    let error: unknown;
    try {
      validateFreshAssignmentV1(assignment);
    } catch (reason) {
      error = reason;
    }
    if (!(error instanceof AssignmentValidationError)) throw new Error('Expected rejection');
    expect(error.issues).toContain('input.kind: invalid_value');
    expect(error.issues).toContain('pronunciation.mode: invalid_value');
    expect(error.issues.join('\n')).not.toContain(secret);
  });
});
