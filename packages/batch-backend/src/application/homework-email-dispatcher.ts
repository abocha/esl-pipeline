import { dispatchHomeworkEmail, type SendHomeworkEmail } from '../domain/homework-email.js';
import { logger } from '../infrastructure/logger.js';
import { botAvailable } from '../infrastructure/student-telegram.js';
import { dispatchBookingNotice } from './portal-notices.js';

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
  const homework = process.env.STUDENT_HOMEWORK_EMAIL_ENABLED === 'true';
  const schedule = process.env.STUDENT_BOOKING_NOTICES_ENABLED === 'true';
  if (!homework && !schedule) return;
  const key = process.env.RESEND_API_KEY?.trim();
  if (!key && !botAvailable()) {
    logger.warn('Homework email delivery paused because Resend is not configured');
    return;
  }
  const send: SendHomeworkEmail = key ? resendHomeworkEmail(key) : async () => 'failed';
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  async function tick() {
    try {
      if (homework) await dispatchHomeworkEmail(send);
      if (schedule) await dispatchBookingNotice(key);
    } catch {
      logger.warn('Homework email dispatch failed. Pending work will be retried.');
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
