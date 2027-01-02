import type { TeacherNotificationLanguage } from '@esl-pipeline/contracts';

import type { NoticeEmail } from './learner-notice-content.js';

export type TeacherNoticeKind =
  'booked' | 'moved' | 'canceled' | 'move_requested' | 'cancel_requested';

export interface TeacherNoticeRenderInput {
  kind: TeacherNoticeKind;
  language: TeacherNotificationLanguage;
  timeZone: string | null;
  studentId: string;
  learnerDisplayName: string;
  startsAt: Date;
  previousStartsAt?: Date | null;
  durationMinutes: number;
  appBaseUrl?: string;
}

const DEFAULT_TEACHER_APP_BASE_URL = 'https://app.eslpipeline.com';
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function sanitizeDisplayName(value: string | undefined, fallback: string, max = 120): string {
  if (!value) return fallback;
  const cleaned = value
    .replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .replace(/\p{Cs}/gu, '\uFFFD')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  if (cleaned.length <= max) return cleaned;
  let end = 0;
  for (const { index, segment } of graphemes.segment(cleaned)) {
    if (index + segment.length >= max) break;
    end = index + segment.length;
  }
  return end ? `${cleaned.slice(0, end).trimEnd()}\u2026` : fallback;
}

function resolveTeacherAppBaseUrl(override?: string): string {
  const raw = (override ?? process.env.TEACHER_APP_BASE_URL ?? DEFAULT_TEACHER_APP_BASE_URL).trim();
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return DEFAULT_TEACHER_APP_BASE_URL;
    }
    return parsed.origin;
  } catch {
    return DEFAULT_TEACHER_APP_BASE_URL;
  }
}

function resolveSafeTimeZone(timeZone: string | null): string | null {
  if (!timeZone) return null;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone });
    return timeZone;
  } catch {
    return null;
  }
}

const entities: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (character) => entities[character]!);

const copy = {
  en: {
    fallbackLearner: 'Learner',
    subjects: {
      booked: (name: string) => `New lesson booked: ${name}`,
      moved: (name: string) => `Lesson rescheduled: ${name}`,
      canceled: (name: string) => `Lesson canceled: ${name}`,
      move_requested: (name: string) => `Late reschedule request: ${name}`,
      cancel_requested: (name: string) => `Late cancellation request: ${name}`,
    },
    headings: {
      booked: 'New lesson booked',
      moved: 'Lesson rescheduled by learner',
      canceled: 'Lesson canceled by learner',
      move_requested: 'Late reschedule request',
      cancel_requested: 'Late cancellation request',
    },
    reviewNote: 'This request is past your notice cutoff and needs your review.',
    learner: 'Learner',
    when: 'Time',
    before: 'Previous time',
    after: 'New time',
    requestedTime: 'Requested time',
    duration: 'Duration',
    minutes: 'min',
    openSchedule: 'Open learner schedule',
    reviewRequest: 'Review learner request',
    fallbackTz: 'Shown in UTC · tutor timezone is not set',
    footer: 'Notification settings',
  },
  ru: {
    fallbackLearner: 'Ученик',
    subjects: {
      booked: (name: string) => `Новая запись на урок: ${name}`,
      moved: (name: string) => `Урок перенесён: ${name}`,
      canceled: (name: string) => `Урок отменён: ${name}`,
      move_requested: (name: string) => `Запрос на поздний перенос: ${name}`,
      cancel_requested: (name: string) => `Запрос на позднюю отмену: ${name}`,
    },
    headings: {
      booked: 'Ученик записался на урок',
      moved: 'Ученик перенёс урок',
      canceled: 'Ученик отменил урок',
      move_requested: 'Запрос на поздний перенос',
      cancel_requested: 'Запрос на позднюю отмену',
    },
    reviewNote: 'Запрос отправлен позже установленного срока и требует вашего решения.',
    learner: 'Ученик',
    when: 'Время',
    before: 'Было',
    after: 'Стало',
    requestedTime: 'Запрошенное время',
    duration: 'Длительность',
    minutes: 'мин',
    openSchedule: 'Открыть расписание ученика',
    reviewRequest: 'Открыть запросы учеников',
    fallbackTz: 'Время в UTC · часовой пояс преподавателя не задан',
    footer: 'Настройки уведомлений',
  },
} as const;

export function renderTeacherNotice(input: TeacherNoticeRenderInput): NoticeEmail {
  const labels = copy[input.language];
  const learnerName = sanitizeDisplayName(input.learnerDisplayName, labels.fallbackLearner);
  const subject = labels.subjects[input.kind](learnerName);
  const heading = labels.headings[input.kind];
  const baseUrl = resolveTeacherAppBaseUrl(input.appBaseUrl);
  const isLateRequest = input.kind === 'move_requested' || input.kind === 'cancel_requested';
  const href = isLateRequest
    ? `${baseUrl}/business/calendar`
    : `${baseUrl}/students/${encodeURIComponent(input.studentId)}/schedule-billing`;
  const settingsHref = `${baseUrl}/business/settings`;
  const actionLabel = isLateRequest ? labels.reviewRequest : labels.openSchedule;

  const safeTz = resolveSafeTimeZone(input.timeZone);
  const locale = input.language === 'ru' ? 'ru-RU' : 'en-GB';
  const formatter = new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: safeTz ? 'shortOffset' : undefined,
    timeZone: safeTz ?? 'UTC',
  });

  const lines: string[] = [`${labels.learner}: ${learnerName}`];
  if (input.kind === 'moved' || input.kind === 'move_requested') {
    if (input.previousStartsAt) {
      lines.push(`${labels.before}: ${formatter.format(input.previousStartsAt)}`);
    }
    const nextLabel = input.kind === 'move_requested' ? labels.requestedTime : labels.after;
    lines.push(`${nextLabel}: ${formatter.format(input.startsAt)}`);
  } else {
    lines.push(`${labels.when}: ${formatter.format(input.startsAt)}`);
  }
  lines.push(`${labels.duration}: ${input.durationMinutes} ${labels.minutes}`);
  if (isLateRequest) {
    lines.push(labels.reviewNote);
  }
  if (!safeTz) {
    lines.push(labels.fallbackTz);
  }

  const text = [
    heading,
    ...lines,
    '',
    `${actionLabel}: ${href}`,
    '',
    `${labels.footer}: ${settingsHref}`,
  ].join('\n');

  const html = `<!doctype html>
<html lang="${input.language}" dir="ltr">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(subject)}</title>
<style>
@media (prefers-color-scheme: dark) {
  .frame { background: #162227 !important; }
  .card { background: #213238 !important; color: #f2f7f6 !important; border-color: #55716f !important; }
  .accent { color: #b8e0d3 !important; }
  .action { background: #b8e0d3 !important; color: #132e2b !important; }
}
</style></head>
<body class="frame" style="margin:0;background:#edf3f1;font:16px/1.55 Arial,sans-serif">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:24px 12px">
<!--[if mso]><table role="presentation" width="560"><tr><td><![endif]-->
<table role="presentation" class="card" width="100%" cellspacing="0" cellpadding="0"
 style="max-width:560px;background:#ffffff;color:#20302e;border:1px solid #c7d9d4;border-radius:16px;text-align:start">
<tr><td style="padding:28px 24px;overflow-wrap:anywhere">
<p class="accent" style="margin:0 0 18px;color:#24534d;font-weight:bold">ESL Pipeline</p>
<h1 style="margin:0 0 18px;font-size:24px;line-height:1.25">${escapeHtml(heading)}</h1>
${lines.map((line) => `<p style="margin:0 0 8px">${escapeHtml(line)}</p>`).join('\n')}
<p style="margin:24px 0"><a class="action" href="${escapeHtml(href)}"
 style="display:inline-block;padding:11px 18px;border-radius:8px;background:#24534d;color:#ffffff;font-size:16px;font-weight:bold;text-decoration:none">${escapeHtml(actionLabel)}</a></p>
<a class="accent" href="${escapeHtml(settingsHref)}" style="color:#24534d;font-size:15px">${escapeHtml(labels.footer)}</a>
</td></tr></table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>`;

  return { subject, text, html };
}
