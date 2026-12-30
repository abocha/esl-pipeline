import { isAxiosError } from 'axios';
import { CalendarDays, Check, ExternalLink, Link2, Paperclip, Plus, Search } from 'lucide-react';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';

import { useWorkspaceTimezone } from '../../context/WorkspaceTimezoneContext';
import apiClient, { buildApiProxyPath } from '../../utils/api-client';
import { dateInputInTimezone } from '../../utils/scheduling-time';
import { formatTutorTime } from '../../utils/tutor-time';
import { MaterialFilters } from '../MaterialFilters';
import { MaterialIcon } from '../MaterialIcon';
import { allMaterials, categoryNames, materialSource, queryMaterials } from '../materialLibrary';
import type { StudentMaterial } from '../studentPortalData';
import { StudioV2Dialog } from '../studio-v2/StudioV2Dialog';
import { DiscardChangesPrompt } from '../system/DiscardChangesPrompt';
import { LoadingPlaceholder } from '../system/LoadingPlaceholder';
import { ProductButton } from '../system/ProductButton';
import { useStudentPageEdits } from './StudentWorkspaceContext';
import './StudentMaterialsPage.css';

const categories = categoryNames(true);
const maxFileBytes = 5 * 1024 * 1024;
type Data = {
  materials: StudentMaterial[];
  lessons: { id: string; startsAt: string; status: string }[];
};
const dateOptions: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' };
const lessonDateOptions: Intl.DateTimeFormatOptions = {
  ...dateOptions,
  hour: '2-digit',
  minute: '2-digit',
};
type LessonChoice = { id: string; label: string; status: string; dates: string; search: string };

const mayBeAdded = (title: string) => `“${title}” may already have been added.`;

function fileProblem(file: File): string {
  if (!/\.(pdf|txt|md|markdown|jpe?g|png|mp3)$/i.test(file.name))
    return 'Choose a PDF, TXT, MD, JPG, PNG or MP3 file.';
  if (!file.size) return 'This file is empty.';
  return file.size > maxFileBytes ? 'Choose a file up to 5 MB.' : '';
}

function fileSize(bytes: number): string {
  return bytes < 1024 * 1024
    ? Math.max(1, Math.round(bytes / 1024)) + ' KB'
    : (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

function linkProblem(value: string): string {
  if (!URL.canParse(value)) return 'Enter a full link, starting with https://.';
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password)
    return 'Use an https:// link without a username or password.';
  // The server limits the encoded link, and non-Latin characters grow when encoded.
  if (url.href.length > 2048) return 'This link is too long. Use a shorter one.';
  return url.hostname === 'homework.eslpipeline.com' ||
    (url.hostname === 'learner.eslpipeline.com' && url.pathname.startsWith('/worksheet/'))
    ? 'Worksheets belong in Homework. Use another link.'
    : '';
}

/** No answer, or a server/proxy error: the change may or may not have been stored. */
function outcomeUnknown(cause: unknown): boolean {
  const status = isAxiosError(cause) ? cause.response?.status : undefined;
  return status === undefined || status >= 500;
}

export default function StudentMaterialsPage() {
  const { studentId } = useParams();
  return studentId ? <Materials key={studentId} studentId={studentId} /> : null;
}

function Materials({ studentId }: { studentId: string }) {
  const timezone = useWorkspaceTimezone();
  const path = buildApiProxyPath('/students/' + encodeURIComponent(studentId) + '/materials');
  const addButton = useRef<HTMLButtonElement>(null);
  const failure = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<Data>();
  const [editing, setEditing] = useState<StudentMaterial>();
  // The add dialog. Closed with an unanswered create, it stays mounted (`held` is its title): it
  // alone has the key and the file that make trying again safe. `id` changes for a new material.
  const [adding, setAdding] = useState<{ id: number; held?: string }>();
  const [query, setQuery] = useState(allMaterials);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    if (!loading) return;
    const controller = new AbortController();
    apiClient
      .get<Data>(path, { signal: controller.signal })
      .then(({ data }) => {
        if (controller.signal.aborted) return;
        // Retry disappears with the error, so keep the keyboard position on the page.
        if (failure.current?.contains(document.activeElement)) addButton.current?.focus();
        setData(data);
        setError(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [path, loading]);
  const lessons = useMemo(() => {
    const choices = new Map<string, LessonChoice>();
    for (const { id, startsAt, status: rawStatus } of data?.lessons ?? []) {
      const label = formatTutorTime(startsAt, timezone, lessonDateOptions, 'en-GB');
      const instant = new Date(startsAt);
      const iso =
        timezone && Number.isFinite(instant.getTime())
          ? dateInputInTimezone(instant, timezone)
          : '';
      const numeric = iso.split('-').reverse().join('.');
      const status = rawStatus.replaceAll('_', ' ');
      const dates = [label, iso, numeric].join(' ').toLowerCase();
      choices.set(id, {
        id,
        label,
        status,
        dates,
        search: [dates, status, rawStatus.replaceAll('_', '-')].join(' ').toLowerCase(),
      });
    }
    return choices;
  }, [data, timezone]);
  // Set when the tutor came from a lesson panel; new and edited links start from that lesson.
  const location = useLocation();
  const fromLesson = lessons.get((location.state as { lessonId?: string } | null)?.lessonId ?? '');
  // Links are replaced as a whole, so never start an edit from a list that may be out of date.
  // aria-disabled keeps focus on the button the dialog returns to.
  const blocked = loading || error;
  function open(target: StudentMaterial | 'new') {
    // Trying an unanswered create again is safe even when the list is out of date.
    const resume = target === 'new' && adding !== undefined;
    if (blocked && !resume) return;
    setNotice('');
    if (target === 'new') setAdding({ id: adding?.id ?? 0 });
    else setEditing(target);
  }
  function closed(recheck: boolean, message = '') {
    setNotice(message);
    // The tutor is asked to look for the item, so do not leave it filtered out.
    if (message) setQuery(allMaterials);
    if (recheck) setLoading(true);
  }
  function saved(message: string) {
    setNotice(message);
    // A new material must not be hidden by filters left over from an earlier search.
    if (!editing) setQuery(allMaterials);
    setLoading(true);
  }
  const visible = queryMaterials(data?.materials ?? [], query, true, (m) =>
    m.lessonIds.map((id) => lessons.get(id)?.dates).join(' '),
  );
  return (
    <section className="sm-page">
      <header className="sm-heading">
        <h2>Materials</h2>
        <ProductButton
          ref={addButton}
          icon={<Plus />}
          aria-disabled={blocked && !adding}
          onClick={() => open('new')}
        >
          Add material
        </ProductButton>
      </header>
      {fromLesson && (
        <p className="sm-lesson">
          <span>Lesson {fromLesson.label}</span>
          <Link
            to={{
              pathname: `/students/${encodeURIComponent(studentId)}/schedule`,
              search: location.search,
              hash: `#lesson-${fromLesson.id}`,
            }}
          >
            Back to lesson
          </Link>
        </p>
      )}
      <p className="sm-notice" role="status">
        {[
          notice,
          adding?.held !== undefined &&
            `${mayBeAdded(adding.held)} “Add material” reopens it so you can try again safely.`,
        ]
          .filter(Boolean)
          .join(' ')}
      </p>
      {error && (
        <div className="sm-failure" role="alert" ref={failure}>
          {data ? 'Could not refresh materials.' : 'Could not load materials.'}
          <ProductButton
            variant="secondary"
            aria-disabled={loading}
            onClick={() => setLoading(true)}
          >
            {loading ? 'Retrying…' : 'Retry'}
          </ProductButton>
        </div>
      )}
      {!data && !error && <LoadingPlaceholder label="Loading materials" kind="materials" />}
      {data?.materials.length === 0 && <p className="sm-empty">No materials yet.</p>}
      {data && data.materials.length > 0 && (
        <>
          <MaterialFilters value={query} onChange={setQuery} en />
          {!visible.length && (
            <div className="sm-empty">
              <p role="status">No materials match.</p>
              <ProductButton variant="quiet" onClick={() => setQuery(allMaterials)}>
                Clear filters
              </ProductButton>
            </div>
          )}
          {visible.length > 0 && (
            <ul className="sm-library" aria-busy={loading}>
              {visible.map((m) => {
                const added = formatTutorTime(m.createdAt, timezone, dateOptions, 'en-GB');
                return (
                  <li key={m.id}>
                    <MaterialIcon format={m.format} />
                    <div>
                      {m.url ? (
                        <a href={m.url} target="_blank" rel="noopener noreferrer">
                          {m.title}
                          <ExternalLink size={15} role="img" aria-label="Opens in a new tab" />
                        </a>
                      ) : (
                        <strong>{m.title}</strong>
                      )}
                      <small>
                        {categories[m.category]} · {materialSource(m)}
                        {added !== '—' && ' · Added ' + added}
                      </small>
                    </div>
                    <ProductButton
                      variant="quiet"
                      className="sm-edit"
                      icon={<CalendarDays />}
                      aria-disabled={blocked}
                      onClick={() => open(m)}
                      aria-label={'Edit lessons for ' + m.title}
                    >
                      {m.lessonIds.length === 0
                        ? 'Link lesson'
                        : m.lessonIds.length === 1
                          ? lessons.get(m.lessonIds[0]!)?.label
                          : m.lessonIds.length + ' lessons'}
                    </ProductButton>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
      {adding && data && (
        <Composer
          key={adding.id}
          path={path}
          lessons={lessons}
          fromLessonId={fromLesson?.id}
          editing="new"
          hidden={adding.held !== undefined}
          hold={(title) => {
            setAdding({ id: adding.id, held: title });
            closed(true);
          }}
          startOver={(title) => {
            setAdding({ id: adding.id + 1 });
            closed(true, `${mayBeAdded(title)} Look for it in the list.`);
          }}
          close={(recheck, message) => {
            setAdding(undefined);
            closed(recheck, message);
          }}
          saved={(message) => {
            setAdding(undefined);
            saved(message);
          }}
        />
      )}
      {editing && data && (
        <Composer
          path={path}
          lessons={lessons}
          fromLessonId={fromLesson?.id}
          editing={editing}
          close={(recheck, message) => {
            setEditing(undefined);
            closed(recheck, message);
          }}
          saved={(message) => {
            setEditing(undefined);
            saved(message);
          }}
        />
      )}
    </section>
  );
}

function Composer({
  editing,
  lessons,
  fromLessonId,
  path,
  hidden = false,
  hold,
  startOver,
  close,
  saved,
}: {
  editing: StudentMaterial | 'new';
  lessons: ReadonlyMap<string, LessonChoice>;
  fromLessonId: string | undefined;
  path: string;
  /** Closed for now, keeping the unanswered create. */
  hidden?: boolean;
  hold?: (title: string) => void;
  startOver?: (title: string) => void;
  close: (recheck: boolean, message?: string) => void;
  saved: (message: string) => void;
}) {
  const linkedBefore = editing !== 'new' ? editing.lessonIds : fromLessonId ? [fromLessonId] : [];
  const [selected, setSelected] = useState(linkedBefore);
  const [lessonQuery, setLessonQuery] = useState('');
  // Selected when the filter was turned on. Unchecked rows stay, so focus and undo are kept.
  const [onlySelected, setOnlySelected] = useState<string[]>();
  const [kind, setKind] = useState<'file' | 'link'>('file');
  const [url, setUrl] = useState('');
  const [file, setFile] = useState<File>();
  const [title, setTitle] = useState<string>();
  const [category, setCategory] = useState('reference');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  // The list on the page may no longer match the server after an unclear or stale save.
  const [recheck, setRecheck] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  // Asked before the draft of an unanswered create is replaced by a new material.
  const [startingOver, setStartingOver] = useState(false);
  // One key for everything this dialog sends: the server stores at most one material for it.
  const [createKey] = useState(() => crypto.randomUUID());
  // A create without a clear answer may or may not be stored. Keep the draft unchanged until the
  // same request gets an answer.
  const [unclear, setUnclear] = useState(false);
  const lessonSearch = useRef<HTMLInputElement>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  const lastFocus = useRef<HTMLElement | null>(null);
  const restoreFocus = useRef(false);
  const paused = saving || discarding || startingOver;
  useEffect(() => {
    // Saving and the discard prompt disable or replace the focused control.
    if (paused) restoreFocus.current = true;
    else if (restoreFocus.current) {
      restoreFocus.current = false;
      const target = lastFocus.current;
      (target?.isConnected && !target.matches(':disabled')
        ? target
        : submitButton.current
      )?.focus();
    }
  }, [paused]);
  const words = lessonQuery.trim().toLowerCase().split(/\s+/);
  // Start with the lessons in question instead of leaving them down the list.
  const first = (id: string) => Number(linkedBefore.includes(id) || id === fromLessonId);
  const visible = Array.from(lessons.values())
    .filter(
      (l) =>
        (!onlySelected || onlySelected.includes(l.id)) &&
        words.every((word) => l.search.includes(word)),
    )
    .sort((a, b) => first(b.id) - first(a.id));
  const suggested =
    kind === 'file'
      ? file?.name
          .replace(/\.[^.]+$/, '')
          .trim()
          .slice(0, 160)
      : undefined;
  const titleValue = title ?? suggested ?? '';
  const name = titleValue.trim();
  const changed =
    selected.length !== linkedBefore.length ||
    selected.some((id) => !linkedBefore.includes(id)) ||
    Boolean(file || url || title) ||
    category !== 'reference';
  function requestClose() {
    if (paused) return;
    if (unclear) hold?.(name);
    else if (changed) setDiscarding(true);
    else close(recheck);
  }
  // Leaving the page loses the draft, and with it the key: ask first, also while it is closed.
  const atRisk = saving || changed || unclear;
  useStudentPageEdits({
    dirty: changed || unclear,
    busy: saving,
    question: unclear
      ? `${mayBeAdded(name)} If you leave, you can no longer try again safely.`
      : editing === 'new'
        ? 'The material has not been added yet. Cancel to go back and finish, or discard it.'
        : 'The lesson links are not saved. Cancel to go back and finish, or discard the change.',
    discard: () =>
      close(
        recheck || unclear,
        unclear ? `${mayBeAdded(name)} Look for it in the list before adding it again.` : '',
      ),
  });
  useEffect(() => {
    if (!atRisk) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [atRisk]);
  const linkHref = kind === 'link' && URL.canParse(url.trim()) ? new URL(url.trim()).href : null;
  function newMaterialProblem() {
    const source =
      kind === 'link' ? linkProblem(url.trim()) : file ? fileProblem(file) : 'Choose a file.';
    return source || (name ? '' : 'Enter a title.');
  }
  async function create() {
    const metadata = { title: name, category, lessonIds: selected };
    const headers = { 'Idempotency-Key': createKey };
    if (linkHref) await apiClient.post(path, { ...metadata, url: linkHref }, { headers });
    else {
      const body = new FormData();
      body.append('metadata', JSON.stringify(metadata));
      body.append('file', file!);
      await apiClient.post(path, body, {
        headers: { ...headers, 'Content-Type': 'multipart/form-data' },
      });
    }
    saved(`Added “${name}”.`);
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (paused) return;
    const problem = editing === 'new' ? newMaterialProblem() : '';
    setError(problem);
    if (problem) return;
    setSaving(true);
    try {
      if (editing === 'new') await create();
      else {
        await apiClient.put(path + '/' + editing.id + '/lessons', { lessonIds: selected });
        saved('Lesson links saved.');
      }
    } catch (cause) {
      const status = isAxiosError(cause) ? cause.response?.status : undefined;
      // Only an answer about the material itself settles whether an earlier attempt was stored.
      // A signed-out or throttled retry says nothing about it.
      if (outcomeUnknown(cause) || (unclear && ![400, 404, 409, 413, 415].includes(status!))) {
        // Repeating is safe: links are replaced as a whole, and a create keeps its key.
        setRecheck(true);
        setUnclear(editing === 'new');
        setError(
          editing === 'new'
            ? `We couldn’t confirm that “${name}” was added. Try again: it won’t be added twice.`
            : 'The save wasn’t confirmed. Try again.',
        );
        return;
      }
      setUnclear(false);
      if (status === 409) {
        // The draft changed after an attempt that did reach the server.
        close(true, 'An earlier version of this material was already added. Check the list.');
      } else if (status === 404) {
        setRecheck(true);
        setError(
          (selected.length
            ? 'A selected lesson'
            : editing === 'new'
              ? 'This student'
              : 'This item') + ' may no longer be available. Close this to refresh the list.',
        );
      } else if (status === 413) setError('Choose a file up to 5 MB.');
      else if (status === 415)
        setError('This file is damaged or doesn’t match its type. Choose another file.');
      else setError('Could not save. Check the material and selected lessons.');
    } finally {
      setSaving(false);
    }
  }
  if (hidden) return null;
  return (
    <StudioV2Dialog
      title={editing === 'new' ? 'Add material' : editing.title}
      closeDisabled={saving}
      onClose={requestClose}
    >
      <form
        className="sm-form"
        noValidate
        onSubmit={save}
        onFocus={(event) => {
          if (!paused) lastFocus.current = event.target;
        }}
      >
        <fieldset disabled={paused || unclear} className="sm-fields">
          {editing === 'new' && (
            <>
              <div className="sm-source" role="group" aria-label="Source">
                {(['file', 'link'] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    aria-pressed={kind === k}
                    onClick={() => {
                      setKind(k);
                      setError('');
                    }}
                  >
                    {k === 'file' ? <Paperclip size={16} /> : <Link2 size={16} />}{' '}
                    {k === 'file' ? 'File' : 'Link'}
                  </button>
                ))}
              </div>
              <div className="sm-input">
                <label className="sm-file" hidden={kind !== 'file'}>
                  <input
                    type="file"
                    aria-label="Choose file"
                    accept=".pdf,.txt,.md,.markdown,.jpg,.jpeg,.png,.mp3"
                    onChange={(e) => {
                      const next = e.target.files?.[0];
                      setFile(next);
                      setError(next ? fileProblem(next) : '');
                    }}
                  />
                  <strong>{file?.name || 'Choose file'}</strong>
                  <small>
                    {file
                      ? fileSize(file.size) + ' · Choose another file'
                      : 'PDF, TXT, MD, JPG, PNG or MP3 · Up to 5 MB'}
                  </small>
                </label>
                {kind === 'link' && (
                  <input
                    type="url"
                    aria-label="HTTPS link"
                    value={url}
                    placeholder="https://"
                    onChange={(e) => setUrl(e.target.value)}
                  />
                )}
              </div>
              <div className="sm-meta">
                <label>
                  Title
                  <input
                    value={titleValue}
                    placeholder="Material title"
                    maxLength={160}
                    onChange={(e) => setTitle(e.target.value)}
                  />
                </label>
                <label>
                  Category
                  <select value={category} onChange={(e) => setCategory(e.target.value)}>
                    {Object.entries(categories).map(([key, value]) => (
                      <option key={key} value={key}>
                        {value}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </>
          )}
          <fieldset className="sm-picker">
            <legend>Linked lessons{editing === 'new' && ' (optional)'}</legend>
            <div className="sm-find">
              <Search size={16} />
              <input
                ref={lessonSearch}
                type="search"
                aria-label="Find a lesson"
                placeholder="Search by date or status"
                value={lessonQuery}
                onChange={(e) => setLessonQuery(e.target.value)}
                onKeyDown={(e) => {
                  // Enter here must not submit the form and publish the material.
                  if (e.key === 'Enter') e.preventDefault();
                }}
              />
              {(selected.length > 0 || onlySelected) && (
                <button
                  type="button"
                  aria-pressed={Boolean(onlySelected)}
                  onClick={() => {
                    // With nothing selected this button goes away, so move on to the search.
                    if (!selected.length) lessonSearch.current?.focus();
                    setOnlySelected(onlySelected ? undefined : selected);
                    setLessonQuery('');
                  }}
                >
                  {onlySelected ? 'Show all' : selected.length + ' selected'}
                </button>
              )}
            </div>
            <div className="sm-matches" key={lessonQuery + Boolean(onlySelected)}>
              {visible.map((l) => {
                const checked = selected.includes(l.id);
                return (
                  <button
                    type="button"
                    key={l.id}
                    aria-pressed={checked}
                    disabled={!checked && selected.length >= 100}
                    onClick={() => {
                      setSelected(
                        checked ? selected.filter((v) => v !== l.id) : [...selected, l.id],
                      );
                    }}
                  >
                    <span className="sm-check">{checked && <Check size={14} />}</span>
                    {l.label}
                    <small>{l.status}</small>
                  </button>
                );
              })}
              {!visible.length && (
                <p role="status">{lessons.size ? 'No matching lessons' : 'No lessons yet'}</p>
              )}
            </div>
          </fieldset>
        </fieldset>
        <div className="sm-footer">
          {startingOver ? (
            <DiscardChangesPrompt
              label="Unconfirmed material"
              question={`${mayBeAdded(name)} A new one can be a second copy that you can’t remove.`}
              keepLabel="Keep this one"
              discardLabel="Start new"
              onKeepEditing={() => setStartingOver(false)}
              onDiscard={() => startOver?.(name)}
            />
          ) : discarding ? (
            <DiscardChangesPrompt
              label="Unsaved material changes"
              onKeepEditing={() => setDiscarding(false)}
              onDiscard={() => close(recheck)}
            />
          ) : (
            <>
              <small role={error ? 'alert' : undefined}>
                {error ||
                  (editing === 'new'
                    ? 'The learner sees this immediately. You can’t rename or remove it later.'
                    : 'Unlinked items stay in Materials.')}
              </small>
              {unclear && !saving && (
                <ProductButton type="button" variant="quiet" onClick={() => setStartingOver(true)}>
                  Start a new material
                </ProductButton>
              )}
              <ProductButton ref={submitButton} type="submit" busy={saving}>
                {saving
                  ? 'Saving…'
                  : unclear
                    ? 'Try again'
                    : editing === 'new'
                      ? 'Add material'
                      : 'Save links'}
              </ProductButton>
            </>
          )}
        </div>
      </form>
    </StudioV2Dialog>
  );
}
