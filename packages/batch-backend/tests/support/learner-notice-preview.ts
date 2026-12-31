import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  homeworkNoticeDisplay,
  type NoticeDetails,
  type NoticeKind,
  renderLearnerNotice,
} from '../../src/domain/learner-notice-content.js';

const start = new Date('2027-01-12T10:30:00Z');
const lessonId = '00000000-0000-4000-8000-000000000184';
const examples: Record<string, { kind: NoticeKind; details?: NoticeDetails; utc?: true }> = {
  booked: { kind: 'booked', details: { kind: 'lesson', start, duration: 50 } },
  moved: {
    kind: 'moved',
    details: { kind: 'lesson', start, previous: new Date('2027-01-11T09:00:00Z'), duration: 50 },
  },
  canceled: { kind: 'canceled', details: { kind: 'lesson', start, duration: 50 } },
  schedule: { kind: 'schedule' },
  reminder: { kind: 'reminder', details: { kind: 'lesson', start } },
  'reminder-utc': { kind: 'reminder_soon', details: { kind: 'lesson', start }, utc: true },
  homework: {
    kind: 'homework',
    details: { kind: 'homework', lessonId, lessonDate: new Date('2027-01-08T23:30:00Z') },
  },
  'homework-undated': {
    kind: 'homework',
    details: { kind: 'homework', lessonId, lessonDate: null },
  },
  payment: {
    kind: 'payment',
    details: { kind: 'payment', amountMinor: 12345, currency: 'EUR', balance: '6' },
  },
};

export function renderNoticeExample(language: string, example: string) {
  if ((language !== 'en' && language !== 'ru') || !Object.hasOwn(examples, example)) return;
  const fixture = examples[example]!;
  const timeZone = fixture.utc ? null : language === 'ru' ? 'Europe/Moscow' : 'Europe/London';
  const details = fixture.details;
  const display =
    example === 'homework' &&
    homeworkNoticeDisplay(
      language === 'ru'
        ? { title: 'Что спросить на ресепшене?', icon: '🌦️' }
        : { title: ' Is a Second Monitor Worth It?', icon: '🌦️' },
    );
  return renderLearnerNotice(
    fixture.kind,
    language,
    timeZone,
    display && details?.kind === 'homework' ? { ...details, display } : details,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (!out) throw Error('Provide an output directory for the synthetic notices.');
  mkdirSync(out, { recursive: true });
  for (const language of ['ru', 'en']) {
    const samples: string[] = [];
    for (const example of Object.keys(examples)) {
      const { email, telegram } = renderNoticeExample(language, example)!;
      writeFileSync(join(out, `${language}-${example}.html`), email.html!);
      samples.push(
        [
          example,
          'TELEGRAM',
          telegram,
          'EMAIL SUBJECT',
          email.subject,
          'EMAIL PLAINTEXT',
          email.text,
        ].join('\n'),
      );
    }
    writeFileSync(
      join(out, `${language}-samples.txt`),
      `Fictional ESL-184 examples\n\n${samples.join('\n\n──────────\n\n')}\n`,
    );
  }
}
