import type { NoticeEmail } from '../domain/learner-notice-content.js';

export async function sendNoticeEmail(
  apiKey: string,
  idempotencyKey: string,
  email: string,
  content: NoticeEmail,
  request = fetch,
) {
  const response = await request('https://api.resend.com/emails', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: {
      Authorization: 'Bearer ' + apiKey,
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify({
      from: 'notifications@eslpipeline.com',
      to: [email],
      subject: content.subject,
      text: content.text,
      html: content.html,
    }),
  });
  await response.body?.cancel();
  if (response.ok) return 'accepted';
  return response.status >= 500 || [408, 409, 429].includes(response.status) ? 'retry' : 'failed';
}
