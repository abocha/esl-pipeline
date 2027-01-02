import { z } from 'zod';

export const TEACHER_DISPLAY_NAME_MAX_LENGTH = 80;

const CONTROL_OR_BIDI_RE = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const DISALLOWED_INPUT_RE = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
// Standalone invisible/filler code points (e.g. ZWSP U+200B, Hangul Filler U+3164, BOM, Braille blank).
const INVISIBLE_FILLER_RE = /[\u00ad\u115f\u1160\u200b\u2060\u2800\u3164\ufeff\uffa0]/gu;
// Used only to verify at least one visible character remains (preserves real Unicode, ZWJ emoji, ZWNJ scripts).
const NON_VISIBLE_ONLY_RE = /[\s\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]/gu;
const LONE_SURROGATE_RE = /\p{Cs}/gu;

export type LearnerNoticePreviewLanguage = 'ru' | 'en';

function hasVisibleCharacters(value: string): boolean {
  return value.replace(NON_VISIBLE_ONLY_RE, '').length > 0;
}

/**
 * Normalize an optional learner-facing teacher display name for safe rendering in
 * plain-text Telegram messages, email subjects/bodies, and HTML (after HTML escaping).
 * Strips control characters, bidi overrides, and invisible filler code points, collapses
 * whitespace, normalizes to NFC, and returns null when no visible characters remain so
 * callers fall back to unattributed notices.
 */
export function normalizeTeacherDisplayName(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(CONTROL_OR_BIDI_RE, ' ')
    .replace(INVISIBLE_FILLER_RE, ' ')
    .replace(LONE_SURROGATE_RE, '\uFFFD')
    .replace(/\s+/g, ' ')
    .trim()
    .normalize('NFC');
  if (!cleaned || !hasVisibleCharacters(cleaned)) return null;
  if (cleaned.length <= TEACHER_DISPLAY_NAME_MAX_LENGTH) return cleaned;
  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let end = 0;
  for (const { index, segment } of graphemes.segment(cleaned)) {
    if (index + segment.length > TEACHER_DISPLAY_NAME_MAX_LENGTH) break;
    end = index + segment.length;
  }
  const truncated = end ? cleaned.slice(0, end).trimEnd() : '';
  if (!truncated || !hasVisibleCharacters(truncated)) return null;
  return truncated;
}

/**
 * API input schema for optional teacher display name in Business settings.
 * Accepts null, empty/whitespace, or invisible-only strings (clears the name to null).
 * Rejects control/bidi characters or values exceeding 80 characters after trimming/collapsing spaces.
 */
export const teacherDisplayNameInputSchema = z
  .union([z.string(), z.null()])
  .transform((value, ctx) => {
    if (value === null) return null;
    if (DISALLOWED_INPUT_RE.test(value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Display name cannot contain control characters.',
      });
      return z.NEVER;
    }
    const normalized = value
      .replace(INVISIBLE_FILLER_RE, ' ')
      .replace(LONE_SURROGATE_RE, '\uFFFD')
      .replace(/\s+/g, ' ')
      .trim()
      .normalize('NFC');
    if (!normalized || !hasVisibleCharacters(normalized)) return null;
    if (normalized.length > TEACHER_DISPLAY_NAME_MAX_LENGTH) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Display name must be at most ${TEACHER_DISPLAY_NAME_MAX_LENGTH} characters.`,
      });
      return z.NEVER;
    }
    return normalized;
  });

export interface LearnerNoticeTeacherAttribution {
  name: string;
  line: string;
  subjectSuffix: string;
}

export function formatLearnerNoticeTeacherAttribution(
  language: LearnerNoticePreviewLanguage,
  teacherDisplayName: string | null | undefined,
): LearnerNoticeTeacherAttribution | null {
  const name = normalizeTeacherDisplayName(teacherDisplayName);
  if (!name) return null;
  const label = language === 'ru' ? 'Преподаватель' : 'Teacher';
  return {
    name,
    line: `${label}: ${name}`,
    subjectSuffix: ` — ${name}`,
  };
}

export interface LearnerNoticePreview {
  language: LearnerNoticePreviewLanguage;
  teacherName: string | null;
  telegram: string;
  emailSubject: string;
  emailHeading: string;
  emailLines: string[];
  emailAction: string;
  emailFooter: string;
}

const PREVIEW_COPY: Record<
  LearnerNoticePreviewLanguage,
  {
    subject: string;
    sampleWhen: string;
    sampleDuration: string;
    action: string;
    footer: string;
  }
> = {
  ru: {
    subject: 'Урок добавлен в расписание',
    sampleWhen: 'Время: 12 января 2027 г. в 13:30 UTC+3',
    sampleDuration: 'Длительность: 50 мин',
    action: 'Открыть расписание',
    footer: 'Настройки уведомлений',
  },
  en: {
    subject: 'Lesson booked',
    sampleWhen: 'Time: 12 January 2027 at 10:30 UTC',
    sampleDuration: 'Duration: 50 min',
    action: 'View schedule',
    footer: 'Notification settings',
  },
};

const PREVIEW_SCHEDULE_URL = 'https://learner.eslpipeline.com/portal?tab=schedule';

/**
 * Representative preview of a detailed learner-facing notification (Telegram and email)
 * using the same teacher attribution and empty-name fallback logic as renderLearnerNotice.
 */
export function buildLearnerNoticePreview(
  language: LearnerNoticePreviewLanguage,
  teacherDisplayName: string | null | undefined,
): LearnerNoticePreview {
  const copy = PREVIEW_COPY[language];
  const attribution = formatLearnerNoticeTeacherAttribution(language, teacherDisplayName);
  const lines = [...(attribution ? [attribution.line] : []), copy.sampleWhen, copy.sampleDuration];
  const emailSubject = attribution ? copy.subject + attribution.subjectSuffix : copy.subject;
  const telegram = [copy.subject, ...lines, '', `${copy.action}: ${PREVIEW_SCHEDULE_URL}`].join(
    '\n',
  );
  return {
    language,
    teacherName: attribution?.name ?? null,
    telegram,
    emailSubject,
    emailHeading: copy.subject,
    emailLines: lines,
    emailAction: copy.action,
    emailFooter: copy.footer,
  };
}
