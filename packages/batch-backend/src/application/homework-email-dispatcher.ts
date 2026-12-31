import { dispatchHomeworkEmail, type SendHomeworkEmail } from '../domain/homework-email.js';
import { logger } from '../infrastructure/logger.js';
import { botAvailable } from '../infrastructure/student-telegram.js';
import { dispatchLearnerNotice, enabledNotices, planLessonReminders } from './portal-notices.js';

export function resendHomeworkEmail(apiKey: string, request = fetch): SendHomeworkEmail {
  return async (jobId, email) => {
    const response = await request('https://api.resend.com/emails', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `homework-published/${jobId}`,
      },
      body: JSON.stringify({
        from: 'notifications@eslpipeline.com',
        to: [email],
        subject: 'Домашнее задание опубликовано',
        text: 'Откройте задание в личном кабинете: https://learner.eslpipeline.com/portal',
      }),
    });
    await response.body?.cancel();
    if (response.ok) return 'accepted';
    return response.status >= 500 || [408, 409, 429].includes(response.status) ? 'retry' : 'failed';
  };
}

export function startHomeworkEmailDispatcher() {
  const kinds = enabledNotices();
  if (!kinds.length) return;
  const homework = kinds.includes('homework');
  const key = process.env.RESEND_API_KEY?.trim();
  if (!key && !botAvailable()) {
    logger.warn('Learner notices paused because neither Resend nor the learner bot is configured');
    return;
  }
  const send: SendHomeworkEmail = key ? resendHomeworkEmail(key) : async () => 'failed';
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  async function tick() {
    if (homework)
      await dispatchHomeworkEmail(send).catch(() => {
        logger.warn('Learner notification check failed', {
          event: 'learner_notification_worker_failed',
          queue: 'homework',
        });
      });
    try {
      await planLessonReminders();
      // A group of reminders can fall due together. Leave the rest to the next check.
      for (let sent = 0; sent < 20 && !closed; sent++)
        if (!(await dispatchLearnerNotice(key))) break;
    } catch {
      logger.warn('Learner notification check failed', {
        event: 'learner_notification_worker_failed',
        queue: 'learner',
      });
    }
    if (!closed)
      timer = setTimeout(() => {
        running = tick();
      }, 5000).unref();
  }
  let running = tick();
  return {
    async close() {
      closed = true;
      clearTimeout(timer);
      await running;
    },
  };
}
