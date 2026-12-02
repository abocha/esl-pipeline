import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

import {
  type AssignmentV1,
  validateAssignmentV1,
  validateFreshAssignmentV1,
} from '@esl-pipeline/contracts';
import { renderLearnerHandoutDocument } from '@esl-pipeline/learner-handout/server';
import type { PronunciationAudioPayload } from '@esl-pipeline/shared-infrastructure';

import { ASSIGNMENT_HTML_RENDERER_VERSION, renderAssignmentToHtml } from '../src/index.js';

const fixture = (): AssignmentV1 =>
  JSON.parse(
    readFileSync(new URL('../../contracts/tests/assignment-fixture.json', import.meta.url), 'utf8'),
  );
const documentFor = async (options = {}) =>
  new JSDOM(await renderAssignmentToHtml(fixture(), options)).window.document;
const primary = (url?: string) => ({
  id: 'resolved-primary',
  kind: 'primary' as const,
  engine: 'provider' as const,
  text: 'Sentence',
  url,
});

describe('native React publication adapter', () => {
  it('keeps Russian scaffolding separate from English practice cues in preview and publication', async () => {
    const input = JSON.parse(
      readFileSync(
        new URL('../../contracts/tests/assignment-grammar-fixture.json', import.meta.url),
        'utf8',
      ),
    );
    input.metadata.instructionLanguage = 'ru';
    input.input.comprehension = [
      {
        prompt: 'Где она работает на этой неделе?',
        answer: 'She is working from home this week.',
        explanation: 'Это временное место работы.',
      },
    ];
    input.practice = [
      {
        title: null,
        instructions:
          'Опишите ситуации. Затем исправьте ошибку.\n0. Example: Today Leo / travel / by train. → Leo is travelling by train today.',
        items: [
          {
            prompt: 'A temporary arrangement this week. Nina / work / from home.',
            answer: 'Nina is working from home this week.',
            explanation: 'Ситуация временная, поэтому нужен present continuous.',
          },
          {
            prompt: 'Correct the error: Nina working from home this week.',
            answer: 'Nina is working from home this week.',
            explanation: 'В этой конструкции перед working нужен is.',
          },
        ],
      },
    ];
    input.metadata.icon = '🧭';
    input.input.studyText.deliveryDirection =
      'DELIVERY_DIRECTION_SENTINEL. Pause after each phrase.';
    input.pronunciation.deliveryDirection =
      'PRIMARY_DELIVERY_DIRECTION_SENTINEL. Stress the signpost.';
    for (const word of input.pronunciation.words)
      word.deliveryDirection = 'WORD_DELIVERY_DIRECTION_SENTINEL. Keep the stressed vowel clear.';
    const assignment = validateFreshAssignmentV1(input);
    const before = JSON.stringify(assignment);
    expect(ASSIGNMENT_HTML_RENDERER_VERSION).toBe(3);
    for (const preview of [true, false]) {
      const doc = new JSDOM(await renderAssignmentToHtml(assignment, { preview })).window.document;
      expect(doc.documentElement.outerHTML).not.toContain('DELIVERY_DIRECTION_SENTINEL');
      const languageOf = (element: Element) => element.closest('[lang]')?.getAttribute('lang');
      const instructions = doc.querySelector('.practice-part > p')!;
      expect(instructions.textContent).toBe('Опишите ситуации. Затем исправьте ошибку.');
      const list = doc.querySelector('.practice-part ol')!;
      expect(list.getAttribute('start')).toBe('0');
      expect(list.firstElementChild?.textContent).toBe(
        'Example: Today Leo / travel / by train. → Leo is travelling by train today.',
      );
      expect(list.children[1]?.textContent).toBe(assignment.practice[0]!.items[0]!.prompt);
      expect(doc.querySelector('details .practice-part ol')?.getAttribute('start')).toBeNull();
      expect(doc.querySelector('details .practice-part')?.textContent).not.toContain('Leo');
      expect(languageOf(instructions)).toBe('ru');
      const prompts = [...doc.querySelectorAll('.practice-part li.plain-text')];
      const copies = [...doc.querySelectorAll('.practice-part .answer-key-item')];
      expect(prompts.map((p) => p.textContent)).toEqual(
        assignment.practice[0]!.items.map((q) => q.prompt),
      );
      expect(copies).toHaveLength(prompts.length);
      for (const [index, prompt] of prompts.entries()) {
        expect(languageOf(prompt)).toBe('en');
        expect(prompt.textContent).not.toMatch(/\p{Script=Cyrillic}/u);
        const copy = copies[index]!;
        expect(copy.querySelector('p')?.textContent).toBe(prompt.textContent);
        expect(languageOf(copy.querySelector('p')!)).toBe('en');
        expect(languageOf(copy.querySelector('p:nth-child(2) span')!)).toBe('en');
        const explanation = copy.querySelector('p:nth-child(3)')!;
        expect(explanation.textContent).toContain(
          assignment.practice[0]!.items[index]!.explanation,
        );
        expect(languageOf(explanation)).toBe('ru');
      }
      const comprehension = assignment.input.comprehension[0]!;
      const question = [...doc.querySelectorAll('li.plain-text')].find(
        (li) => li.textContent === comprehension.prompt,
      )!;
      expect(languageOf(question)).toBe('ru');
      const key = doc.querySelector('.answer-key-item')!;
      expect(key.querySelector('p')?.textContent).toBe(comprehension.prompt);
      expect(languageOf(key.querySelector('p')!)).toBe('ru');
      expect(languageOf(key.querySelector('p:nth-child(2) span')!)).toBe('en');
      expect(key.querySelector('p:nth-child(3)')?.textContent).toContain(comprehension.explanation);
      expect(languageOf(key.querySelector('p:nth-child(3)')!)).toBe('ru');
    }
    expect(JSON.stringify(assignment)).toBe(before);
  });
  it.each([
    { instructionLanguage: 'ru', prompt: 'Что она делает на этой неделе?', expectedLanguage: 'ru' },
    {
      instructionLanguage: 'ru',
      prompt: "What is different about Nina's work this week?",
      expectedLanguage: 'en',
    },
    {
      instructionLanguage: 'pt-BR',
      prompt: 'O que ela faz esta semana?',
      expectedLanguage: 'pt-BR',
    },
    { instructionLanguage: 'en', prompt: 'What is she doing this week?', expectedLanguage: 'en' },
    {
      instructionLanguage: undefined,
      prompt: 'What is she doing this week?',
      expectedLanguage: 'en',
    },
  ])(
    'annotates comprehension question "$prompt" with $expectedLanguage under $instructionLanguage support in preview and publication',
    async ({ instructionLanguage, prompt, expectedLanguage }) => {
      const assignment = fixture();
      if (instructionLanguage) assignment.metadata.instructionLanguage = instructionLanguage;
      const explanation =
        instructionLanguage === 'ru' ? 'Это временное занятие.' : 'Support explanation';
      assignment.input.comprehension = [
        { prompt, answer: 'She is working from home this week.', explanation },
      ];
      const before = JSON.stringify(assignment);
      for (const preview of [true, false]) {
        const doc = new JSDOM(await renderAssignmentToHtml(assignment, { preview })).window
          .document;
        const languageOf = (element: Element) => element.closest('[lang]')?.getAttribute('lang');
        const question = [...doc.querySelectorAll('li.plain-text')].find(
          (li) => li.textContent === prompt,
        )!;
        expect(languageOf(question)).toBe(expectedLanguage);
        const key = doc.querySelector('.answer-key-item')!;
        expect(key.querySelector('p')?.textContent).toBe(prompt);
        expect(languageOf(key.querySelector('p')!)).toBe(expectedLanguage);
        expect(key.querySelector('p:nth-child(3)')?.textContent).toContain(explanation);
        expect(languageOf(key.querySelector('p:nth-child(3)')!)).toBe(instructionLanguage ?? 'en');
        expect(languageOf(key.querySelector('p:nth-child(2) span')!)).toBe('en');
        expect(languageOf(doc.querySelector('.study-text p')!)).toBe('en');
        expect(languageOf(doc.querySelector('.mission-key-language li')!)).toBe('en');
        const practice = doc.querySelector('.practice-part ol li')!;
        expect(languageOf(practice)).toBe('en');
        const practiceAnswer = doc.querySelector('.practice-part .answer-key-item p')!;
        expect(languageOf(practiceAnswer)).toBe('en');
      }
      expect(JSON.stringify(assignment)).toBe(before);
      expect(ASSIGNMENT_HTML_RENDERER_VERSION).toBe(3);
    },
  );

  it.each(['teacher', 'null', 'legacy'] as const)(
    'excludes all internal/ambiguous rationale from the entire %s publication HTML',
    async (shape) => {
      const fresh = JSON.parse(
        readFileSync(
          new URL('../../contracts/tests/assignment-rationale-fixture.json', import.meta.url),
          'utf8',
        ),
      );
      const assignment = validateAssignmentV1(
        shape === 'legacy'
          ? { ...fixture(), rationale: 'ESL24_AMBIGUOUS_LEGACY_ONLY' }
          : { ...fresh, teacherRationale: shape === 'null' ? null : fresh.teacherRationale },
      );
      assignment.teacherFollowUp = {
        warmUp: 'ESL32_WARMUP_PRIVATE',
        correctionFocus: 'ESL32_CORRECTION_PRIVATE',
      };
      const before = JSON.stringify(assignment);
      for (const preview of [false, true]) {
        const html = await renderAssignmentToHtml(assignment, { preview });
        expect(html).not.toContain('ESL24_TEACHER_ONLY');
        expect(html).not.toContain('ESL24_AMBIGUOUS_LEGACY_ONLY');
        expect(html).not.toContain('ESL32_WARMUP_PRIVATE');
        expect(html).not.toContain('ESL32_CORRECTION_PRIVATE');
        const doc = new JSDOM(html).window.document;
        expect(doc.querySelector('#assignment-section-6') !== null).toBe(shape !== 'legacy');
        expect(html.includes('Why This Helps You')).toBe(shape !== 'legacy');
        expect(html.includes(fresh.learnerRationale)).toBe(shape !== 'legacy');
        expect(
          doc.querySelector('#assignment-section-6')?.nextElementSibling?.textContent ?? null,
        ).toBe(shape === 'legacy' ? null : fresh.learnerRationale);
        expect(doc.querySelector('#assignment-section-7')?.textContent).toContain('7.');
        expect(doc.querySelector('#assignment-section-8')).toBeNull();
      }
      expect(JSON.stringify(assignment)).toBe(before);
    },
  );

  it('delegates the full document to learner-handout and keeps renderer identity separate', async () => {
    const assignment = fixture();
    const before = JSON.stringify(assignment);
    const html = await renderAssignmentToHtml(assignment);
    expect(html).toBe(renderLearnerHandoutDocument({ assignment }));
    expect(JSON.stringify(assignment)).toBe(before);
    expect(ASSIGNMENT_HTML_RENDERER_VERSION).toBe(3);
  });

  it.each([
    {
      structured: undefined,
      fallback: 'https://audio.test/url-only.mp3',
      expected: 'https://audio.test/url-only.mp3',
    },
    {
      structured: primary('https://audio.test/structured.mp3'),
      fallback: 'https://audio.test/fallback.mp3',
      expected: 'https://audio.test/structured.mp3',
    },
    {
      structured: primary(),
      fallback: 'https://audio.test/fallback.mp3',
      expected: 'https://audio.test/fallback.mp3',
    },
    {
      structured: primary('javascript:evil()'),
      fallback: 'https://audio.test/fallback.mp3',
      expected: 'https://audio.test/fallback.mp3',
    },
    { structured: undefined, fallback: 'data:audio/mp3,evil', expected: null },
    { structured: undefined, fallback: undefined, expected: null },
  ])(
    'preserves primary URL precedence and admits safe media: $expected',
    async ({ structured, fallback, expected }) => {
      const doc = await documentFor({
        studyTextAudioUrl: 'https://audio.test/study.mp3',
        pronunciationAudioUrl: fallback,
        pronunciationAudio: { mode: 'shadow_sentence', primaryClip: structured },
      });
      expect(doc.querySelector('audio[aria-label="Study audio"]')?.getAttribute('src')).toBe(
        'https://audio.test/study.mp3',
      );
      expect(
        doc
          .querySelector('audio[aria-label="Pronunciation sentence audio"]')
          ?.getAttribute('src') ?? null,
      ).toBe(expected);
      expect(
        doc.querySelector('[data-assignment-pronunciation] .audio-placeholder')?.textContent ??
          null,
      ).toBe(expected ? null : 'Pronunciation sentence audio: audio unavailable');
    },
  );

  it('maps item clips by index and minimal-pair side, never by duplicate word text or payload order', async () => {
    const assignment = fixture();
    assignment.pronunciation = {
      target: 'Vowels',
      focus: 'Contrast',
      action: 'Repeat',
      deliverable: 'Say both',
      mode: 'minimal_pair',
      pairs: [0, 1].map(() => ({
        left: { text: 'ship', transcription: null },
        right: { text: 'sheep', transcription: null },
      })),
    };
    const audio: PronunciationAudioPayload = {
      mode: 'minimal_pair',
      itemClips: [
        {
          id: 'right-1',
          kind: 'pair_right',
          itemIndex: 1,
          engine: 'provider',
          text: 'sheep',
          url: 'https://audio.test/right-1.mp3',
        },
        {
          id: 'left-0',
          kind: 'pair_left',
          itemIndex: 0,
          engine: 'provider',
          text: 'ship',
          url: 'https://audio.test/left-0.mp3',
        },
        {
          id: 'right-0',
          kind: 'pair_right',
          itemIndex: 0,
          engine: 'provider',
          text: 'sheep',
          url: 'javascript:evil()',
        },
        { id: 'left-1', kind: 'pair_left', itemIndex: 1, engine: 'provider', text: 'ship' },
      ],
    };
    const before = JSON.stringify(audio);
    const doc = new JSDOM(await renderAssignmentToHtml(assignment, { pronunciationAudio: audio }))
      .window.document;
    const buttons = [...doc.querySelectorAll<HTMLButtonElement>('[data-pronunciation-clip]')];
    expect(buttons.map((b) => b.dataset.pronunciationClip)).toEqual([
      'left-0',
      'right-0',
      'left-1',
      'right-1',
    ]);
    expect(buttons.map((b) => b.dataset.audioUrl ?? null)).toEqual([
      'https://audio.test/left-0.mp3',
      null,
      null,
      'https://audio.test/right-1.mp3',
    ]);
    expect(buttons.map((b) => b.disabled)).toEqual([false, true, true, false]);
    expect(JSON.stringify(audio)).toBe(before);
  });

  it('preserves unavailable item controls, preview placeholders and safe source attribution', async () => {
    const preview = await documentFor({ preview: true });
    expect([...preview.querySelectorAll('.audio-placeholder')].map((p) => p.textContent)).toEqual([
      'Study audio: Audio track generating...',
      'Pronunciation sentence audio: Audio track generating...',
    ]);
    expect(
      preview.querySelector('[data-pronunciation-item] button')?.hasAttribute('disabled'),
    ).toBe(true);
    const assignment = fixture();
    assignment.input.kind = 'authentic';
    assignment.input.source = {
      ...assignment.input.source,
      title: 'Authentic title',
      attribution: 'Original author',
      url: 'https://source.test/article',
    };
    assignment.input.media = [
      { kind: 'video', url: 'https://www.youtube.com/watch?v=abcdefghijk' },
      { kind: 'audio', url: 'javascript:evil()' },
    ];
    const doc = new JSDOM(
      await renderAssignmentToHtml(assignment, {
        preview: true,
        studyTextAudioUrl: 'javascript:evil()',
      }),
    ).window.document;
    expect(doc.querySelector('main')?.textContent).toContain('Original author');
    expect(doc.querySelector('a')?.getAttribute('href')).toBe('https://source.test/article');
    expect(doc.querySelector('iframe')?.getAttribute('src')).toBe(
      'https://www.youtube.com/embed/abcdefghijk',
    );
    expect(doc.querySelector('audio')).toBeNull();
    expect(doc.querySelector('details.study-text')?.previousElementSibling?.className).toBe(
      'audio-placeholder',
    );
    assignment.input.source.url = 'javascript:evil()';
    expect(
      new JSDOM(await renderAssignmentToHtml(assignment)).window.document.querySelector('a'),
    ).toBeNull();
  });

  it('passes only explicit safe h2/h3 presentation colors', async () => {
    const doc = await documentFor({ headingTheme: { h2: '#f2c94c', h3: '#9b51e0' } });
    const style = doc.querySelector<HTMLElement>('.learner-handout')!.style;
    expect(style.getPropertyValue('--theme-h2')).toBe('#f2c94c');
    expect(style.getPropertyValue('--theme-h3')).toBe('#9b51e0');
    const unsafe = await documentFor({
      headingTheme: { h2: '</style><script>evil()</script>', h3: 'url(https://evil.test)' },
    });
    expect(unsafe.querySelector('.learner-handout')?.getAttribute('style')).toBeNull();
    expect(unsafe.querySelectorAll('script')).toHaveLength(1);
  });

  it('renders through the built html-publisher entry in plain Node with compiled CSS/playback assets', async () => {
    const assignment = fixture();
    const options = {
      pronunciationAudioUrl: 'https://audio.test/main.mp3',
      headingTheme: { h2: '#f2c94c' },
    };
    const expected = await renderAssignmentToHtml(assignment, options);
    const script = `import {readFileSync} from 'node:fs';
      import {registerHooks} from 'node:module';
      registerHooks({resolve(specifier, context, next) {
        if (/vite|\\.tsx$/.test(specifier)) throw new Error('Development runtime imported');
        return next(specifier, context);
      }});
      if (typeof window !== 'undefined' || typeof document !== 'undefined') throw new Error('DOM leaked');
      const entry = import.meta.resolve('@esl-pipeline/html-publisher');
      if (!entry.endsWith('/dist/src/index.js')) throw new Error('Publisher is not built');
      const server = import.meta.resolve('@esl-pipeline/learner-handout/server');
      if (!server.endsWith('/dist/server.js')) throw new Error('Handout is not built');
      const css = readFileSync(new URL('./handout.css', server), 'utf8');
      const playback = readFileSync(new URL('./pronunciation-playback.js', server), 'utf8');
      const {renderAssignmentToHtml} = await import(entry);
      const {assignment, options} = JSON.parse(readFileSync(0, 'utf8'));
      globalThis.fetch = () => { throw new Error('Network read'); };
      globalThis.Date = class { constructor() { throw new Error('Clock read'); } static now() { throw new Error('Clock read'); } };
      Math.random = () => { throw new Error('Random read'); };
      const html = await renderAssignmentToHtml(assignment, options);
      if (!html.includes(css) || !html.includes(playback)) throw new Error('Compiled assets missing from HTML');
      process.stdout.write(html);`;
    for (const TZ of ['UTC', 'Asia/Saigon', 'Pacific/Honolulu']) {
      expect(
        execFileSync(process.execPath, ['--input-type=module', '-e', script], {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          input: JSON.stringify({ assignment, options }),
          env: {
            ...process.env,
            TZ,
            NODE_ENV: TZ === 'UTC' ? 'production' : 'development',
            HANDOUT_BASE_URL: 'https://unused.invalid',
          },
          encoding: 'utf8',
        }),
      ).toBe(expected);
    }
  });
});
