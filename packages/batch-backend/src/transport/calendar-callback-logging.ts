/** Covers callback variants before routing, including percent-encoded and not-found paths. */
export function isGoogleCalendarCallbackUrl(url: string): boolean {
  const path = url.split('?')[0] ?? '';
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    /* malformed percent encoding still uses prefix */
  }
  return /^\/(?:api\/)?google\/calendar(?:\/|$)/i.test(decoded);
}
export function safeHttpLogUrl(url: string): string {
  if (isGoogleCalendarCallbackUrl(url)) return 'google_calendar_callback';
  if (/^\/(?:api\/)?_homework-share(?:\/|[?]|$)/i.test(url)) return 'homework_share';
  if (/^\/(?:api\/)?student(?:\/|[?]|$)/i.test(url)) return 'student_portal';
  return url;
}
