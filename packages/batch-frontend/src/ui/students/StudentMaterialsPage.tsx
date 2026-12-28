import { isAxiosError } from 'axios';
import { CalendarDays, Check, ExternalLink, Link2, Paperclip, Plus, Search } from 'lucide-react';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';

import { useWorkspaceTimezone } from '../../context/WorkspaceTimezoneContext';
import apiClient, { buildApiProxyPath } from '../../utils/api-client';
import { dateInputInTimezone } from '../../utils/scheduling-time';
import { formatTutorTime } from '../../utils/tutor-time';
import { MaterialFilters } from '../MaterialFilters';
import { MaterialIcon } from '../MaterialIcon';
import { allMaterials, categoryNames, materialSource, queryMaterials } from '../materialLibrary';
import type { StudentMaterial } from '../studentPortalData';
import { DiscardChangesPrompt } from '../studio-v2/DiscardChangesPrompt';
import { StudioV2Dialog } from '../studio-v2/StudioV2Dialog';
import { LoadingPlaceholder } from '../system/LoadingPlaceholder';
import { ProductButton } from '../system/ProductButton';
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
  return url.hostname === 'homework.eslpipeline.com' ||
    (url.hostname === 'learner.eslpipeline.com' && url.pathname.startsWith('/worksheet/'))
    ? 'Worksheets belong in Homework. Use another link.'
    : '';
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
  const [editing, setEditing] = useState<StudentMaterial | 'new'>();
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
  // Links are replaced as a whole, so never start an edit from a list that may be out of date.
  // aria-disabled keeps focus on the button the dialog returns to.
  const blocked = loading || error;
  function open(target: StudentMaterial | 'new') {
    if (blocked) return;
    setNotice('');
    setEditing(target);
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
          aria-disabled={blocked}
          onClick={() => open('new')}
        >
          Add material
        </ProductButton>
      </header>
      <p className="sm-notice" role="status">
        {notice}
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
      {!data && !error && <LoadingPlaceholder label="Loading materials" />}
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
      {editing && data && (
        <Composer
          path={path}
          lessons={lessons}
          editing={editing}
          close={(recheck) => {
            setEditing(undefined);
            if (recheck) setLoading(true);
          }}
          saved={(message) => {
            setEditing(undefined);
            setNotice(message);
            // A new material must not be hidden by filters left over from an earlier search.
            if (editing === 'new') setQuery(allMaterials);
            setLoading(true);
          }}
        />
      )}
    </section>
  );
}

function Composer({
  editing,
  lessons,
  path,
  close,
  saved,
}: {
  editing: StudentMaterial | 'new';
  lessons: ReadonlyMap<string, LessonChoice>;
  path: string;
  close: (recheck: boolean) => void;
  saved: (message: string) => void;
}) {
  const [selected, setSelected] = useState(editing === 'new' ? [] : editing.lessonIds);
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
  const returnFocus = useRef<HTMLElement | null>(null);
  const words = lessonQuery.trim().toLowerCase().split(/\s+/);
  // When editing, start with the lessons already linked instead of leaving them down the list.
  const linkedBefore = editing === 'new' ? [] : editing.lessonIds;
  const visible = Array.from(lessons.values())
    .filter(
      (l) =>
        (!onlySelected || onlySelected.includes(l.id)) &&
        words.every((word) => l.search.includes(word)),
    )
    .sort((a, b) => Number(linkedBefore.includes(b.id)) - Number(linkedBefore.includes(a.id)));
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
    // After an unconfirmed save the tutor is told to close, so do not ask again.
    if (!changed || recheck) return close(recheck);
    if (discarding) return;
    returnFocus.current = document.activeElement as HTMLElement | null;
    setDiscarding(true);
  }
  function newMaterialProblem() {
    const source =
      kind === 'link' ? linkProblem(url.trim()) : file ? fileProblem(file) : 'Choose a file.';
    return source || (name ? '' : 'Enter a title.');
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving || discarding) return;
    const problem = editing === 'new' ? newMaterialProblem() : '';
    setError(problem);
    if (problem) return;
    setSaving(true);
    try {
      if (editing !== 'new') {
        await apiClient.put(path + '/' + editing.id + '/lessons', { lessonIds: selected });
        saved('Lesson links saved.');
        return;
      }
      const metadata = { title: name, category, lessonIds: selected };
      if (kind === 'link') {
        await apiClient.post(path, { ...metadata, url: new URL(url.trim()).href });
      } else {
        const body = new FormData();
        body.append('metadata', JSON.stringify(metadata));
        body.append('file', file!);
        await apiClient.post(path, body, { headers: { 'Content-Type': 'multipart/form-data' } });
      }
      saved(`Added “${name}”.`);
    } catch (cause) {
      const status = isAxiosError(cause) ? cause.response?.status : undefined;
      if (status === undefined || status >= 500) {
        setRecheck(true);
        setError(
          editing === 'new'
            ? 'The save wasn’t confirmed. Close this and check the list before adding it again.'
            : 'The save wasn’t confirmed. Try again.',
        );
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
  return (
    <StudioV2Dialog
      title={editing === 'new' ? 'Add material' : editing.title}
      closeDisabled={saving}
      onClose={requestClose}
    >
      <form className="sm-form" onSubmit={save}>
        <fieldset disabled={saving} className="sm-fields">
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
                    required
                    value={url}
                    maxLength={2048}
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
                    required={kind === 'link'}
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
          {discarding ? (
            <DiscardChangesPrompt
              label="Unsaved material changes"
              onKeepEditing={() => {
                setDiscarding(false);
                returnFocus.current?.focus();
              }}
              onDiscard={() => close(false)}
            />
          ) : (
            <>
              <small role={error ? 'alert' : undefined}>
                {error ||
                  (editing === 'new'
                    ? 'The learner sees this immediately. You can’t rename or remove it later.'
                    : 'Unlinked items stay in Materials.')}
              </small>
              <ProductButton type="submit" busy={saving}>
                {saving ? 'Saving…' : editing === 'new' ? 'Add material' : 'Save links'}
              </ProductButton>
            </>
          )}
        </div>
      </form>
    </StudioV2Dialog>
  );
}
