import type { LoaderFunctionArgs, ShouldRevalidateFunction } from 'react-router-dom';

export type Lesson = {
  id: string;
  startsAt: string;
  durationMinutes: number;
  status: 'scheduled' | 'completed' | 'canceled' | 'no_show';
  homework: string[];
};
export type StudentMaterial = {
  format: 'pdf' | 'md' | 'txt' | 'png' | 'jpg' | 'mp3' | 'link';
  url: string | null;
  id: string;
  title: string;
  category: 'reference' | 'practice' | 'other';
  createdAt: string;
  lessonIds: string[];
};
export type Home = {
  materials: StudentMaterial[];
  lessons: Lesson[];
  balance: number;
  payments: { date: string; amountMinor: number; currency: string }[];
};

// The router keeps the current screen while checking access to the next one.
// No student data is saved in browser storage or route history.
export async function loadStudentPortal({
  request,
}: LoaderFunctionArgs): Promise<Home | 'error' | 'signed-out'> {
  try {
    const response = await fetch('/api/student/home', {
      signal: request.signal,
      cache: 'no-store',
    });
    if (response.status === 401) return 'signed-out';
    if (!response.ok) return 'error';
    return (await response.json()) as Home;
  } catch {
    return 'error';
  }
}

function isLessonList(url: URL) {
  return (
    url.pathname === '/portal' &&
    ['history', 'lessons', 'homework'].includes(url.searchParams.get('tab') ?? '')
  );
}

// Filtering already visible lessons needs no round trip. Recheck access on every
// screen change, direct lesson link and explicit revalidation.
const shouldRevalidate: ShouldRevalidateFunction = ({
  currentUrl,
  nextUrl,
  defaultShouldRevalidate,
}) => {
  if (currentUrl.search !== nextUrl.search && isLessonList(currentUrl) && isLessonList(nextUrl))
    return false;
  return defaultShouldRevalidate;
};

export const portalData = { loader: loadStudentPortal, shouldRevalidate };
