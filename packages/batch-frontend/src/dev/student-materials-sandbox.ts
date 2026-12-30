import type { StudentMaterial } from '../ui/studentPortalData';

type SandboxLesson = { id: string; startsAt: string; status: string };
type WorkflowLesson = SandboxLesson & { studentId: string; title: string | null };
type SandboxLibrary = { materials: StudentMaterial[]; lessons: SandboxLesson[] };
export type StudentMaterialsSandboxResult = { status: number; data?: unknown };

const maxBytes = 5 * 1024 * 1024;
const uuid = (group: number, index: number) =>
  `00000000-0000-4000-8${String(group).padStart(3, '0')}-${String(index).padStart(12, '0')}`;

// Fictional examples only. Twice-weekly lessons give the picker a realistic amount to search.
function alexLibrary(): SandboxLibrary {
  const newest = Date.parse('2026-07-16T15:00:00.000Z');
  const lessons = Array.from({ length: 48 }, (_, index) => {
    const daysBack = Math.floor(index / 2) * 7 + (index % 2 ? 2 : 0);
    const status =
      index < 4 ? 'scheduled' : index === 9 ? 'canceled' : index === 17 ? 'no_show' : 'completed';
    return {
      id: uuid(1, index + 1),
      startsAt: new Date(newest - daysBack * 86_400_000).toISOString(),
      status,
    };
  });
  const lessonIds = (...indexes: number[]) => indexes.map((index) => lessons[index]!.id);
  const rows: Omit<StudentMaterial, 'id'>[] = [
    {
      title: 'Airport announcements: listening practice',
      format: 'mp3',
      url: null,
      category: 'practice',
      createdAt: '2026-07-02T16:20:00.000Z',
      lessonIds: lessonIds(4),
    },
    {
      title: 'Cambridge Dictionary',
      format: 'link',
      url: 'https://dictionary.cambridge.org/',
      category: 'reference',
      createdAt: '2026-06-25T10:05:00.000Z',
      lessonIds: [],
    },
    {
      title:
        'Past simple and present perfect: when to use each one, with examples from our lessons',
      format: 'pdf',
      url: null,
      category: 'reference',
      createdAt: '2026-06-18T16:10:00.000Z',
      lessonIds: lessonIds(8, 10, 13),
    },
    {
      title: 'Hotel check-in role cards',
      format: 'pdf',
      url: null,
      category: 'practice',
      createdAt: '2026-06-11T16:15:00.000Z',
      lessonIds: lessonIds(10),
    },
    {
      title: 'City map for giving directions',
      format: 'png',
      url: null,
      category: 'practice',
      createdAt: '2026-05-28T16:00:00.000Z',
      lessonIds: lessonIds(14, 15),
    },
    {
      title: 'Travel vocabulary',
      format: 'md',
      url: null,
      category: 'reference',
      createdAt: '2026-05-14T15:55:00.000Z',
      lessonIds: [],
    },
    {
      title: 'BBC Learning English: 6 Minute English',
      format: 'link',
      url: 'https://www.bbc.co.uk/learningenglish/english/features/6-minute-english',
      category: 'practice',
      createdAt: '2026-04-30T09:40:00.000Z',
      lessonIds: lessonIds(22),
    },
    {
      title: 'Course plan',
      format: 'txt',
      url: null,
      category: 'other',
      createdAt: '2026-02-03T12:00:00.000Z',
      lessonIds: [],
    },
    {
      title: 'Whiteboard photo',
      format: 'jpg',
      url: null,
      category: 'other',
      createdAt: '2026-02-05T16:05:00.000Z',
      lessonIds: lessonIds(46),
    },
  ];
  return {
    lessons,
    materials: rows
      .map((row, index) => ({ ...row, id: uuid(2, index + 1) }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
  };
}

/** The same fictional items, linked to the lessons of the walkthrough week by lesson title. */
function workflowLibrary(lessons: WorkflowLesson[]): SandboxLibrary {
  const { materials } = alexLibrary();
  const links: Record<string, string[]> = {
    'Hotel check-in role cards': ['Travel plans'],
    'Airport announcements: listening practice': ['Travel plans'],
    'BBC Learning English: 6 Minute English': ['Travel plans', 'Workplace updates'],
  };
  for (const material of materials)
    material.lessonIds = lessons
      .filter(({ title }) => title && links[material.title]?.includes(title))
      .map(({ id }) => id);
  return { materials, lessons: [] };
}

function record(value: unknown): Record<string, unknown> {
  try {
    const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function resourceUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !URL.canParse(value)) return null;
  const url = new URL(value);
  const worksheet =
    url.hostname === 'homework.eslpipeline.com' ||
    (url.hostname === 'learner.eslpipeline.com' && url.pathname.startsWith('/worksheet/'));
  return url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    url.href.length <= 2048 &&
    !worksheet
    ? url.href
    : null;
}

const signatures: Partial<Record<StudentMaterial['format'], number[]>> = {
  pdf: [0x25, 0x50, 0x44, 0x46],
  png: [0x89, 0x50, 0x4e, 0x47],
  jpg: [0xff, 0xd8, 0xff],
};

// Approximates the server's content check well enough to rehearse a rejected file.
async function fileFormat(file: File): Promise<StudentMaterial['format'] | null> {
  const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
  const format = { jpeg: 'jpg', markdown: 'md' }[extension] ?? extension;
  if (!file.size || !['pdf', 'txt', 'md', 'png', 'jpg', 'mp3'].includes(format)) return null;
  const known = format as StudentMaterial['format'];
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  return (signatures[known] ?? []).every((byte, index) => head[index] === byte) ? known : null;
}

/**
 * In-memory stand-in for the tutor Materials routes. With `failures`, the first load fails. Then the
 * first save is stored but its response and the next list request are lost, the second gets no answer
 * and is stored only after the next list request, and the third succeeds but its list refresh fails.
 */
export function createStudentMaterialsSandbox({
  failures = false,
  library: provided,
  newId,
  workflowLessons,
}: {
  failures?: boolean;
  /** Use a caller-owned library for every learner instead of the built-in one. */
  library?: SandboxLibrary;
  newId?: () => string;
  /** Link the built-in library to these lessons, read again on every request. */
  workflowLessons?: WorkflowLesson[];
} = {}) {
  const libraries = new Map([
    ['student-alex', workflowLessons ? workflowLibrary(workflowLessons) : alexLibrary()],
  ]);
  let failNextLoad = failures;
  let saves = 0;
  let storeLate: (() => void) | undefined;
  let added = 0;
  // Like the server, one create key stores one material and repeats its answer.
  const created = new Map<string, string>();

  return async (
    method: string,
    path: string,
    body: unknown,
    createKey?: string,
  ): Promise<StudentMaterialsSandboxResult | undefined> => {
    const route = /^\/students\/([^/]+)\/materials(?:\/([^/]+)\/lessons)?$/.exec(path);
    if (!route) return undefined;
    const studentId = decodeURIComponent(route[1]!);
    const library = provided ?? libraries.get(studentId) ?? { materials: [], lessons: [] };
    libraries.set(studentId, library);
    if (workflowLessons)
      library.lessons = workflowLessons
        .filter((lesson) => lesson.studentId === studentId)
        .map(({ id, startsAt, status }) => ({ id, startsAt, status }))
        .reverse();

    if (method === 'get' && !route[2]) {
      if (failNextLoad) {
        failNextLoad = false;
        return { status: 503 };
      }
      const data = structuredClone(library);
      storeLate?.();
      storeLate = undefined;
      return { status: 200, data };
    }

    const file = body instanceof FormData ? body.get('file') : null;
    const fields = record(body instanceof FormData ? body.get('metadata') : body);
    const linked = Array.isArray(fields.lessonIds) ? fields.lessonIds : [];
    const lessonIds = library.lessons.map(({ id }) => id).filter((id) => linked.includes(id));
    const allLessonsFound = lessonIds.length === linked.length;
    let id: string;
    let store: () => void;

    if (method === 'put' && route[2]) {
      const material = library.materials.find((item) => item.id === route[2]);
      if (!material || !allLessonsFound) return { status: 404 };
      store = () => {
        material.lessonIds = lessonIds;
      };
      id = material.id;
    } else if (method === 'post' && !route[2]) {
      const request = createKey && studentId + ' ' + createKey;
      const earlier = request && created.get(request);
      if (earlier) return { status: 201, data: { id: earlier } };
      let format: StudentMaterial['format'] | null = 'link';
      let url: string | null = null;
      if (file instanceof File) {
        if (file.size > maxBytes) return { status: 413 };
        format = await fileFormat(file);
        if (!format) return { status: 415 };
      } else {
        url = resourceUrl(fields.url);
        if (!url) return { status: 400 };
      }
      const title = typeof fields.title === 'string' ? fields.title.trim() : '';
      if (!title || title.length > 160) return { status: 400 };
      if (!allLessonsFound) return { status: 404 };
      id = newId?.() ?? uuid(3, ++added);
      const material: StudentMaterial = {
        id,
        title,
        format,
        url,
        category: fields.category as StudentMaterial['category'],
        createdAt: new Date().toISOString(),
        lessonIds,
      };
      const materialId = id;
      store = () => {
        if (request && created.has(request)) return;
        if (request) created.set(request, materialId);
        library.materials.unshift(material);
      };
    } else return undefined;

    saves += 1;
    if (failures && saves === 2) {
      storeLate = store;
      return { status: 0 };
    }
    store();
    if (failures && (saves === 1 || saves === 3)) failNextLoad = true;
    if (failures && saves === 1) return { status: 0 };
    return { status: method === 'post' ? 201 : 200, data: { id } };
  };
}
