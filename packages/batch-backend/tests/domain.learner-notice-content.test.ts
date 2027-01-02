import { describe, expect, it } from 'vitest';

import {
  buildLearnerNoticePreview,
  normalizeTeacherDisplayName,
  TEACHER_DISPLAY_NAME_MAX_LENGTH,
  teacherDisplayNameInputSchema,
} from '@esl-pipeline/contracts';

import { renderLearnerNotice } from '../src/domain/learner-notice-content.js';

describe('learner-notice-content teacher display name attribution', () => {
  const lessonDetails = {
    kind: 'lesson' as const,
    start: new Date('2027-01-12T10:30:00Z'),
    duration: 50,
  };

  it('keeps fallback output byte-for-byte identical when teacher display name is empty, whitespace, or invisible-only', () => {
    const baselineEn = renderLearnerNotice('booked', 'en', 'UTC', lessonDetails);
    const baselineRu = renderLearnerNotice('booked', 'ru', 'Europe/Moscow', lessonDetails);

    for (const empty of [
      undefined,
      null,
      '',
      '   ',
      '\u200e\u202e   ',
      '\u200b',
      '\u3164',
      '\u200b\u3164\ufeff\u2800',
      '\u200d\ufe0f',
    ]) {
      expect(renderLearnerNotice('booked', 'en', 'UTC', lessonDetails, empty)).toEqual(baselineEn);
      expect(renderLearnerNotice('booked', 'ru', 'Europe/Moscow', lessonDetails, empty)).toEqual(
        baselineRu,
      );
    }

    expect(baselineEn.email.subject).toBe('Lesson booked');
    expect(baselineEn.telegram).not.toContain('Teacher:');
    expect(baselineRu.email.subject).toBe('Урок добавлен в расписание');
    expect(baselineRu.telegram).not.toContain('Преподаватель:');
  });

  it('adds localized teacher attribution to Telegram and Email (subject, plaintext, HTML) and preserves real Unicode names', () => {
    const enNotice = renderLearnerNotice('booked', 'en', 'UTC', lessonDetails, '  Alex   Carter  ');
    expect(enNotice.email.subject).toBe('Lesson booked — Alex Carter');
    expect(enNotice.telegram).toContain('Lesson booked\nTeacher: Alex Carter\n');
    expect(enNotice.email.text).toContain('Teacher: Alex Carter');
    expect(enNotice.email.html).toContain('<title>Lesson booked — Alex Carter</title>');
    expect(enNotice.email.html).toContain('<p style="margin:0 0 8px">Teacher: Alex Carter</p>');

    const ruNotice = renderLearnerNotice(
      'homework',
      'ru',
      'Europe/Moscow',
      { kind: 'homework', lessonId: 'lesson-1', lessonDate: null },
      'Ольга Смирнова',
    );
    expect(ruNotice.email.subject).toBe('Домашнее задание опубликовано — Ольга Смирнова');
    expect(ruNotice.telegram).toContain(
      'Домашнее задание опубликовано\nПреподаватель: Ольга Смирнова\n',
    );
    expect(ruNotice.email.html).toContain(
      '<p style="margin:0 0 8px">Преподаватель: Ольга Смирнова</p>',
    );

    // Real Unicode scripts (Hangul, ZWJ emoji, Persian with ZWNJ) are preserved intact.
    expect(normalizeTeacherDisplayName('김민수')).toBe('김민수');
    expect(normalizeTeacherDisplayName('👩‍🏫 Ms. Lee')).toBe('👩‍🏫 Ms. Lee');
    expect(normalizeTeacherDisplayName('می\u200cخواهم')).toBe('می\u200cخواهم');
  });

  it('escapes HTML and strips control/bidi characters from teacher display names', () => {
    const unsafe = `O'Reilly & <script>alert("xss")</script>\r\nBcc: evil@example.test\u202e`;
    const notice = renderLearnerNotice('payment', 'en', 'UTC', undefined, unsafe);

    expect(notice.email.subject).not.toMatch(/[\r\n\u202e]/);
    expect(notice.telegram).not.toContain('\r');
    expect(notice.email.html).not.toContain('<script>');
    expect(notice.email.html).toContain(
      'O&#39;Reilly &amp; &lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; Bcc: evil@example.test',
    );
  });

  it('matches buildLearnerNoticePreview attribution, duration, and fallback behavior in both languages', () => {
    const previewEmptyEn = buildLearnerNoticePreview('en', '\u200b\u3164');
    expect(previewEmptyEn.teacherName).toBeNull();
    expect(previewEmptyEn.emailSubject).toBe('Lesson booked');
    expect(previewEmptyEn.telegram).not.toContain('Teacher:');
    expect(previewEmptyEn.emailLines).toContain('Duration: 50 min');

    const previewSetRu = buildLearnerNoticePreview('ru', '  Ольга   Смирнова ');
    expect(previewSetRu.teacherName).toBe('Ольга Смирнова');
    expect(previewSetRu.emailSubject).toBe('Урок добавлен в расписание — Ольга Смирнова');
    expect(previewSetRu.telegram).toContain('Преподаватель: Ольга Смирнова');
    expect(previewSetRu.emailLines[0]).toBe('Преподаватель: Ольга Смирнова');
    expect(previewSetRu.emailLines).toContain('Длительность: 50 мин');
  });

  it('validates teacher display name API input, treats invisible-only as null, and truncates overly long values safely', () => {
    expect(teacherDisplayNameInputSchema.parse(null)).toBeNull();
    expect(teacherDisplayNameInputSchema.parse('   ')).toBeNull();
    expect(teacherDisplayNameInputSchema.parse('\u200b')).toBeNull();
    expect(teacherDisplayNameInputSchema.parse('\u3164')).toBeNull();
    expect(teacherDisplayNameInputSchema.parse('\u200b\u3164\ufeff')).toBeNull();
    expect(teacherDisplayNameInputSchema.parse('  Ольга   Смирнова  ')).toBe('Ольга Смирнова');
    expect(teacherDisplayNameInputSchema.parse('김민수')).toBe('김민수');
    expect(teacherDisplayNameInputSchema.safeParse('Bad\nHeader').success).toBe(false);
    expect(teacherDisplayNameInputSchema.safeParse('Bad\u202eBidi').success).toBe(false);
    expect(
      teacherDisplayNameInputSchema.safeParse('A'.repeat(TEACHER_DISPLAY_NAME_MAX_LENGTH + 1))
        .success,
    ).toBe(false);

    const longNormalized = normalizeTeacherDisplayName('A'.repeat(120));
    expect(longNormalized).toHaveLength(TEACHER_DISPLAY_NAME_MAX_LENGTH);
  });
});
