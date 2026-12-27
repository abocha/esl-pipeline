import { CalendarDays, Check, Link2, Paperclip, Plus, Search, X } from 'lucide-react';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';

import { useWorkspaceTimezone } from '../../context/WorkspaceTimezoneContext';
import apiClient, { buildApiProxyPath } from '../../utils/api-client';
import { dateInputInTimezone } from '../../utils/scheduling-time';
import { formatTutorTime } from '../../utils/tutor-time';
import { MaterialIcon } from '../MaterialIcon';
import type { StudentMaterial } from '../studentPortalData';
import './StudentMaterialsPage.css';

const categories = { reference: 'Reference', practice: 'Optional practice', other: 'Other' };
type Data = {
  materials: StudentMaterial[];
  lessons: { id: string; startsAt: string; status: string }[];
};
const lessonDateOptions: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
};
type LessonChoice = { id: string; label: string; status: string; search: string };

export default function StudentMaterialsPage() {
  const { studentId } = useParams();
  return studentId ? <Materials key={studentId} studentId={studentId} /> : null;
}

function Materials({ studentId }: { studentId: string }) {
  const timezone = useWorkspaceTimezone();
  const path = buildApiProxyPath('/students/' + encodeURIComponent(studentId) + '/materials');
  const [data, setData] = useState<Data>();
  const [editing, setEditing] = useState<StudentMaterial | 'new'>();
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    if (!loading) return;
    const controller = new AbortController();
    apiClient
      .get<Data>(path, { signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted) setData(data);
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
      choices.set(id, {
        id,
        label,
        status,
        search: [label, iso, numeric, status].join(' ').toLowerCase(),
      });
    }
    return choices;
  }, [data, timezone]);
  return (
    <section className="sm-page">
      <div className="sm-line">
        <h2>Materials</h2>
        <button
          className="sm-primary"
          disabled={loading || error}
          type="button"
          onClick={() => setEditing('new')}
        >
          <Plus size={17} />
          Add material
        </button>
      </div>
      {error && (
        <div role="alert">
          Could not refresh materials.{' '}
          <button
            onClick={() => {
              setError(false);
              setLoading(true);
            }}
          >
            Retry
          </button>
        </div>
      )}
      <div className="sm-library" aria-busy={loading}>
        {!data && loading && (
          <div className="sm-skeleton" role="status" aria-label="Loading materials" />
        )}
        {data?.materials.length === 0 && <p>No materials yet.</p>}
        {data?.materials.map((m) => (
          <article key={m.id}>
            <MaterialIcon format={m.format} />
            <div>
              <strong>{m.title}</strong>
              <small>
                {categories[m.category]} ·{' '}
                {m.url ? new URL(m.url).hostname : m.format.toUpperCase()}
              </small>
            </div>
            <button
              className="sm-edit"
              disabled={loading || error}
              onClick={() => setEditing(m)}
              aria-label={'Edit lessons for ' + m.title}
            >
              <CalendarDays size={16} />
              {m.lessonIds.length === 0
                ? 'Link lesson'
                : m.lessonIds.length === 1
                  ? lessons.get(m.lessonIds[0]!)?.label
                  : m.lessonIds.length + ' lessons'}
            </button>
          </article>
        ))}
      </div>
      {editing && data && (
        <Composer
          path={path}
          lessons={lessons}
          editing={editing}
          close={() => setEditing(undefined)}
          saved={() => {
            setEditing(undefined);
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
  close: () => void;
  saved: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState(editing === 'new' ? [] : editing.lessonIds);
  const [lessonQuery, setLessonQuery] = useState('');
  const [onlySelected, setOnlySelected] = useState(false);
  const [kind, setKind] = useState<'file' | 'link'>('file');
  const [url, setUrl] = useState('');
  const [file, setFile] = useState<File>();
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('reference');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  const words = lessonQuery.trim().toLowerCase().split(/\s+/);
  const visible = Array.from(lessons.values()).filter(
    (l) =>
      (!onlySelected || selected.includes(l.id)) && words.every((word) => l.search.includes(word)),
  );
  const suggested = kind === 'file' ? file?.name.replace(/\.[^.]+$/, '').slice(0, 160) : undefined;
  const name = title.trim() || suggested || '';
  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    setError('');
    setSaving(true);
    try {
      if (editing !== 'new')
        await apiClient.put(path + '/' + editing.id + '/lessons', { lessonIds: selected });
      else {
        const metadata = { title: name, category, lessonIds: selected };
        if (!name) {
          setError('Enter a title.');
          return;
        }
        if (kind === 'link') {
          const target = new URL(url);
          if (
            target.protocol !== 'https:' ||
            target.username ||
            target.password ||
            target.hostname === 'homework.eslpipeline.com'
          ) {
            setError('Use an HTTPS resource link. Worksheets belong in Homework.');
            return;
          }
          await apiClient.post(path, { ...metadata, url: target.href });
        } else {
          if (!file || !file.size || file.size > 5242880) {
            setError('Choose a file up to 5 MB.');
            return;
          }
          const body = new FormData();
          body.append('metadata', JSON.stringify(metadata));
          body.append('file', file);
          await apiClient.post(path, body, { headers: { 'Content-Type': 'multipart/form-data' } });
        }
      }
      saved();
    } catch {
      setError('Could not save. Check the material and selected lessons.');
    } finally {
      setSaving(false);
    }
  }
  return (
    <dialog
      className="sm-dialog"
      ref={dialog}
      aria-labelledby="sm-heading"
      onCancel={(event) => {
        event.preventDefault();
        if (!saving) close();
      }}
    >
      <form onSubmit={save}>
        <div className="sm-line">
          <h3 id="sm-heading">{editing === 'new' ? 'Add material' : editing.title}</h3>
          <button type="button" disabled={saving} aria-label="Cancel" onClick={close}>
            <X size={19} />
          </button>
        </div>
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
                      setFile(e.target.files?.[0]);
                      setError('');
                    }}
                  />
                  <strong>{file?.name || 'Choose file'}</strong>
                  <small>PDF, TXT, MD, JPG, PNG or MP3 · Up to 5 MB</small>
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
                    value={title}
                    placeholder={suggested || 'Material title'}
                    required={!suggested}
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
            <legend>Linked lessons</legend>
            <div className="sm-find">
              <Search size={16} />
              <input
                type="search"
                aria-label="Find a lesson"
                placeholder="Search by date or status"
                value={lessonQuery}
                onChange={(e) => setLessonQuery(e.target.value)}
              />
              <button
                type="button"
                aria-pressed={onlySelected}
                disabled={!selected.length}
                onClick={() => {
                  setOnlySelected(!onlySelected);
                  setLessonQuery('');
                }}
              >
                {onlySelected
                  ? 'Show all'
                  : selected.length
                    ? selected.length + ' selected'
                    : 'Optional'}
              </button>
            </div>
            <div className="sm-matches" key={lessonQuery + onlySelected}>
              {visible.map((l) => {
                const checked = selected.includes(l.id);
                return (
                  <button
                    type="button"
                    key={l.id}
                    aria-pressed={checked}
                    disabled={!checked && selected.length >= 100}
                    onClick={() => {
                      if (checked && selected.length === 1) setOnlySelected(false);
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
          <small role={error ? 'alert' : undefined}>
            {error ||
              (editing === 'new'
                ? 'Visible to the learner immediately.'
                : 'Unlinked items stay in Materials.')}
          </small>
          <button type="submit" className="sm-primary" disabled={saving}>
            {saving ? 'Saving…' : editing === 'new' ? 'Add material' : 'Save links'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
