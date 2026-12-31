import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const flags = new Set([
  'CADDY_LEARNER_MODE',
  'STUDENT_PORTAL_ENABLED',
  'STUDENT_PORTAL_ROLLOUT',
  'STUDENT_PORTAL_PILOT_EMAIL',
  'STUDENT_PORTAL_PILOT_STUDENT_ID',
  'STUDENT_EMAIL_CODE_ENABLED',
  'STUDENT_TELEGRAM_ENABLED',
  'STUDENT_HOMEWORK_EMAIL_ENABLED',
  'STUDENT_BOOKING_ENABLED',
  'STUDENT_BOOKING_NOTICES_ENABLED',
  'STUDENT_PAYMENT_NOTICES_ENABLED',
  'STUDENT_LESSON_REMINDERS_ENABLED',
  'STUDENT_DETAILED_NOTICES_ENABLED',
]);

/** Only these feature keys can appear in diagnostics. Values never leave this process. */
export function duplicateLearnerFlags(source) {
  const seen = new Set();
  const duplicates = new Set();
  let quote = '';
  function continues(value) {
    for (let i = 0; i < value.length; i++) {
      if (value[i] === '\\' && (quote === '"' || value[i + 1] === quote)) i++;
      else if (value[i] === quote) return false;
    }
    return true;
  }
  for (const line of source.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (quote) {
      if (!continues(line)) quote = '';
      continue;
    }
    const match = /^\s*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?:[=:](.*)|(?:#.*)?)$/.exec(
      line,
    );
    if (!match) continue;
    const key = match[1];
    if (flags.has(key)) {
      if (seen.has(key)) duplicates.add(key);
      seen.add(key);
    }
    const value = (match[2] ?? '').trimStart();
    if (value[0] === "'" || value[0] === '"') {
      quote = value[0];
      if (!continues(value.slice(1))) quote = '';
    }
  }
  return [...duplicates].sort();
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const duplicates = duplicateLearnerFlags(readFileSync(process.argv[2], 'utf8'));
    if (duplicates.length) {
      console.error('Remove duplicate learner feature settings: ' + duplicates.join(', '));
      process.exitCode = 1;
    }
  } catch {
    console.error('Could not read the production environment for the learner settings check.');
    process.exitCode = 1;
  }
}
