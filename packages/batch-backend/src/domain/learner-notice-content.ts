import { formatLearnerNoticeTeacherAttribution } from '@esl-pipeline/contracts';

export type ScheduleKind = 'booked' | 'moved' | 'canceled' | 'schedule';
export type NoticeKind = 'homework' | 'payment' | 'reminder' | 'reminder_soon' | ScheduleKind;
type Language = 'ru' | 'en';
export type HomeworkNoticeDisplay = { title?: string; icon?: string };

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function compactDisplay(value: string | undefined, max: number) {
  if (!value) return;
  const text = value
    // Keep emoji joiners while removing control characters and bidi overrides.
    .replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .replace(/\p{Cs}/gu, '\uFFFD')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= max) return text || undefined;
  let end = 0;
  for (const { index, segment } of graphemes.segment(text)) {
    if (index + segment.length >= max) break;
    end = index + segment.length;
  }
  return end ? `${text.slice(0, end).trimEnd()}…` : undefined;
}

export function homeworkNoticeDisplay(
  metadata: HomeworkNoticeDisplay,
): HomeworkNoticeDisplay | null {
  const title = compactDisplay(metadata.title, 160);
  // AssignmentV1 admits up to 32 code points, which may use 64 UTF-16 units.
  const icon = compactDisplay(metadata.icon, 64);
  return title || icon ? { title, icon } : null;
}

export type NoticeDetails =
  | { kind: 'lesson'; start: Date; previous?: Date; duration?: number }
  | { kind: 'payment'; amountMinor: number; currency: string; balance: string }
  | {
      kind: 'homework';
      lessonId: string;
      lessonDate: Date | null;
      display?: HomeworkNoticeDisplay | null;
    };

export type NoticeEmail = {
  subject: string;
  text: string;
  html?: string;
  // Outbox metadata for rechecking the source of a frozen homework date.
  homeworkLessonDate?: string;
};
export const detailedNoticesAvailable = () =>
  process.env.STUDENT_DETAILED_NOTICES_ENABLED === 'true';

const copy = {
  ru: {
    subjects: {
      homework: 'Домашнее задание опубликовано',
      booked: 'Урок добавлен в расписание',
      moved: 'Урок перенесён',
      canceled: 'Урок отменён',
      schedule: 'Расписание уроков изменилось',
      payment: 'Оплата записана',
      reminder: 'Напоминание об уроке',
      reminder_soon: 'Скоро урок',
    },
    homework: 'Открыть задание',
    schedule: 'Открыть расписание',
    payment: 'Открыть историю оплат',
    when: 'Время',
    before: 'Было',
    after: 'Стало',
    duration: 'Длительность',
    minutes: 'мин',
    amount: 'Оплата',
    balance: 'Остаток занятий',
    asOf: 'на момент подготовки уведомления',
    lessonDate: 'Дата урока',
    fallback: 'Время в UTC · часовой пояс не выбран',
    dateFallback: 'Дата в UTC · часовой пояс не выбран',
    footer: 'Настройки уведомлений',
  },
  en: {
    subjects: {
      homework: 'Homework is ready',
      booked: 'Lesson booked',
      moved: 'Lesson rescheduled',
      canceled: 'Lesson canceled',
      schedule: 'Lesson schedule updated',
      payment: 'Payment recorded',
      reminder: 'Lesson reminder',
      reminder_soon: 'Your lesson starts soon',
    },
    homework: 'Open homework',
    schedule: 'View schedule',
    payment: 'View payment history',
    when: 'Time',
    before: 'Previous time',
    after: 'New time',
    duration: 'Duration',
    minutes: 'min',
    amount: 'Payment',
    balance: 'Lesson balance',
    asOf: 'when this notice was prepared',
    lessonDate: 'Lesson date',
    fallback: 'Times in UTC · no time zone selected',
    dateFallback: 'Date in UTC · no time zone selected',
    footer: 'Notification settings',
  },
} as const;
const portal = 'https://learner.eslpipeline.com/portal';
const settings = portal + '?tab=settings';
const legacyText: Record<NoticeKind, readonly [string, string]> = {
  homework: ['Домашнее задание опубликовано', 'Открыть кабинет: ' + portal],
  booked: ['Урок добавлен в расписание', 'Откройте расписание: ' + portal + '?tab=schedule'],
  moved: ['Урок перенесён', 'Откройте расписание: ' + portal + '?tab=schedule'],
  canceled: ['Урок отменён', 'Откройте расписание: ' + portal + '?tab=schedule'],
  schedule: ['Расписание уроков изменилось', 'Откройте расписание: ' + portal + '?tab=schedule'],
  payment: [
    'Преподаватель записал оплату',
    'История оплат и остаток занятий: ' + portal + '?tab=payments',
  ],
  reminder: ['Напоминание об уроке', 'Точное время: ' + portal + '?tab=schedule'],
  reminder_soon: ['Скоро урок', 'Точное время: ' + portal + '?tab=schedule'],
};

export function legacyLearnerNotice(kind: NoticeKind): NoticeEmail {
  const [subject, next] = legacyText[kind];
  return { subject, text: subject + '. ' + next };
}

const entities: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (character) => entities[character]!);

export function renderLearnerNotice(
  kind: NoticeKind,
  language: Language,
  timeZone: string | null,
  details?: NoticeDetails,
  teacherDisplayName?: string | null,
) {
  const labels = copy[language];
  const subject = labels.subjects[kind];
  const attribution = formatLearnerNoticeTeacherAttribution(language, teacherDisplayName);
  const emailSubject = attribution ? subject + attribution.subjectSuffix : subject;
  const action =
    kind === 'homework' ? labels.homework : kind === 'payment' ? labels.payment : labels.schedule;
  const href =
    kind === 'homework'
      ? details?.kind === 'homework'
        ? portal + '/lessons/' + encodeURIComponent(details.lessonId) + '?tab=homework'
        : portal + '?tab=homework'
      : portal + (kind === 'payment' ? '?tab=payments' : '?tab=schedule');
  const lines: string[] = attribution ? [attribution.line] : [];
  const locale = language === 'ru' ? 'ru-RU' : 'en-GB';
  if (details?.kind === 'lesson') {
    const format = new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: timeZone ? 'shortOffset' : undefined,
      timeZone: timeZone ?? 'UTC',
    });
    if (details.previous) lines.push(labels.before + ': ' + format.format(details.previous));
    lines.push(
      (details.previous ? labels.after : labels.when) + ': ' + format.format(details.start),
    );
    if (details.duration !== undefined)
      lines.push(labels.duration + ': ' + details.duration + ' ' + labels.minutes);
    if (!timeZone) lines.push(labels.fallback);
  } else if (details?.kind === 'payment') {
    // The ESL ledger uses hundredths for every currency, including JPY and older records.
    const amount = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(
      details.amountMinor / 100,
    );
    lines.push(labels.amount + ': ' + amount + ' ' + details.currency);
    lines.push(
      `${labels.balance}: ${new Intl.NumberFormat(locale).format(BigInt(details.balance))} (${labels.asOf})`,
    );
  } else if (details?.kind === 'homework') {
    const heading = [details.display?.icon, details.display?.title].filter(Boolean).join(' ');
    if (heading) lines.push(heading);
    if (details.lessonDate) {
      const date = new Intl.DateTimeFormat(locale, {
        dateStyle: 'long',
        timeZone: timeZone ?? 'UTC',
      }).format(details.lessonDate);
      lines.push(`${labels.lessonDate}: ${date}`);
      if (!timeZone) lines.push(labels.dateFallback);
    }
  }
  const telegram = [subject, ...lines, '', action + ': ' + href].join('\n');
  const email: NoticeEmail = {
    subject: emailSubject,
    text: telegram + '\n\n' + labels.footer + ': ' + settings,
    homeworkLessonDate:
      details?.kind === 'homework' ? details.lessonDate?.toISOString() : undefined,
    html: `<!doctype html>
<html lang="${language}" dir="ltr">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(emailSubject)}</title>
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
<h1 style="margin:0 0 18px;font-size:26px;line-height:1.2">${escapeHtml(subject)}</h1>
${lines.map((line) => `<p style="margin:0 0 8px">${escapeHtml(line)}</p>`).join('\n')}
<p style="margin:24px 0"><a class="action" href="${escapeHtml(href)}"
 style="display:inline-block;padding:11px 18px;border-radius:8px;background:#24534d;color:#ffffff;font-size:16px;font-weight:bold">${escapeHtml(action)}</a></p>
<a class="accent" href="${settings}" style="color:#24534d;font-size:16px">${escapeHtml(labels.footer)}</a>
</td></tr></table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>`,
  };
  return { telegram, email };
}
