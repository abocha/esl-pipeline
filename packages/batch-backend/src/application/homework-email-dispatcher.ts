import { dispatchHomeworkEmail, type SendHomeworkEmail } from '../domain/homework-email.js';
import { sendNoticeEmail } from '../infrastructure/learner-notice-email.js';
import { logger } from '../infrastructure/logger.js';
import { botAvailable } from '../infrastructure/student-telegram.js';
import { dispatchLearnerNotice, enabledNotices, planLessonReminders } from './portal-notices.js';
import { dispatchTeacherNotice, teacherNoticesEnabled } from './teacher-notices.js';

export function resendHomeworkEmail(apiKey: string, request = fetch): SendHomeworkEmail {
  return (jobId, email, content) =>
    sendNoticeEmail(apiKey, 'homework-published/' + jobId, email, content, request);
}

export function startHomeworkEmailDispatcher() {
  const kinds = enabledNotices();
  const teacher = teacherNoticesEnabled();
  if (!kinds.length && !teacher) return;
  const homework = kinds.includes('homework');
  const key = process.env.RESEND_API_KEY?.trim();
  if (!key && (!kinds.length || !botAvailable())) {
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
    if (kinds.length) {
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
    }
    if (teacher && key) {
      try {
        for (let sent = 0; sent < 20 && !closed; sent++)
          if (!(await dispatchTeacherNotice(key))) break;
      } catch {
        logger.warn('Teacher notification check failed', {
          event: 'teacher_notification_worker_failed',
          queue: 'teacher',
        });
      }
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
