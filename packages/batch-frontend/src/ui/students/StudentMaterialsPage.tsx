import { type FormEvent, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';

import apiClient, { buildApiProxyPath } from '../../utils/api-client';
import type { StudentMaterial } from '../studentPortalData';
import './StudentMaterialsPage.css';

const categories = { reference: 'Reference', practice: 'Optional practice', other: 'Other' };
type Data = {
  materials: StudentMaterial[];
  lessons: { id: string; startsAt: string; status: string }[];
};
export default function StudentMaterialsPage() {
  const { studentId } = useParams();
  return studentId ? <Materials key={studentId} studentId={studentId} /> : null;
}

function Materials({ studentId }: { studentId: string }) {
  const path = buildApiProxyPath('/students/' + encodeURIComponent(studentId) + '/materials');
  const [data, setData] = useState<Data>();
  const [editing, setEditing] = useState<StudentMaterial | 'new'>();
  const [selected, setSelected] = useState<string[]>([]);
  const [lessonQuery, setLessonQuery] = useState('');
  const [kind, setKind] = useState('file');
  const [url, setUrl] = useState('');
  const [file, setFile] = useState<File>();
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('reference');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (data || error) return;
    const controller = new AbortController();
    apiClient
      .get<Data>(path, { signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted) setData(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('Could not load materials.');
      });
    return () => controller.abort();
  }, [path, data, error]);
  function edit(item?: StudentMaterial) {
    setEditing(item ?? 'new');
    setSelected(item?.lessonIds ?? []);
    setLessonQuery('');
    setTitle('');
    setCategory('reference');
    setFile(undefined);
    setKind('file');
    setUrl('');
    setError('');
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!editing || saving) return;
    setError('');
    setSaving(true);
    try {
      if (editing === 'new') {
        if (kind === 'link') {
          const target = new URL(url);
          if (
            target.protocol !== 'https:' ||
            target.username ||
            target.password ||
            target.hostname === 'homework.eslpipeline.com'
          ) {
            setError(
              'Use an HTTPS resource link without credentials. Worksheets belong in Homework.',
            );
            return;
          }
          await apiClient.post(path, {
            title: title.trim(),
            category,
            lessonIds: selected,
            url: target.href,
          });
        } else {
          if (!file || !title.trim() || file.size > 5242880 || !file.size) {
            setError('Choose a supported file up to 5 MB and enter a title.');
            return;
          }
          const body = new FormData();
          body.append(
            'metadata',
            JSON.stringify({ title: title.trim(), category, lessonIds: selected }),
          );
          body.append('file', file);
          await apiClient.post(path, body, { headers: { 'Content-Type': 'multipart/form-data' } });
        }
      } else {
        await apiClient.put(path + '/' + editing.id + '/lessons', { lessonIds: selected });
      }
      setEditing(undefined);
      setData(undefined);
    } catch {
      setError('Could not save. Check the file or link and selected lessons, then try again.');
    } finally {
      setSaving(false);
    }
  }
  const date = (value: string) =>
    new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const lessons = new Map(data?.lessons.map((l) => [l.id, date(l.startsAt)]));
  const query = lessonQuery.trim().toLocaleLowerCase();
  const matchingLessons = (data?.lessons ?? []).filter((lesson) => {
    if (selected.includes(lesson.id)) return false;
    const label = lessons.get(lesson.id) ?? '';
    const haystack = (
      label +
      ' ' +
      lesson.startsAt.slice(0, 10) +
      ' ' +
      lesson.status
    ).toLocaleLowerCase();
    return query.split(/\s+/).every((word) => haystack.includes(word));
  });
  const visibleLessons = matchingLessons.slice(0, query ? 8 : 4);
  return (
    <section className="sm-page">
      <div className="sm-line">
        <h2>Materials</h2>
        {data && !editing && (
          <button type="button" className="sm-primary" onClick={() => edit()}>
            Add material
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {!data &&
        (error ? (
          <button
            type="button"
            onClick={() => {
              setError('');
            }}
          >
            Retry
          </button>
        ) : (
          <p role="status">Loading materials…</p>
        ))}
      {editing && data && (
        <form onSubmit={save} className="sm-composer">
          <div className="sm-compose-heading">
            <h3>{editing === 'new' ? 'Add material' : 'Edit linked lessons'}</h3>
            <p>
              {editing === 'new'
                ? 'Share a file or a useful link with this learner.'
                : 'Choose where this material appears.'}
            </p>
          </div>
          <fieldset disabled={saving}>
            {editing === 'new' ? (
              <>
                <label>
                  Source
                  <select
                    value={kind}
                    onChange={(e) => {
                      setKind(e.target.value);
                      setError('');
                      setFile(undefined);
                    }}
                  >
                    <option value="file">File</option>
                    <option value="link">External link</option>
                  </select>
                </label>
                {kind === 'link' ? (
                  <label key="external">
                    HTTPS link
                    <input
                      type="url"
                      required
                      value={url}
                      maxLength={2048}
                      placeholder="https://"
                      onChange={(e) => setUrl(e.target.value)}
                    />
                  </label>
                ) : (
                  <label className="sm-file">
                    File · PDF, TXT, MD, JPG, PNG or MP3 · up to 5 MB
                    <input
                      type="file"
                      accept=".pdf,.txt,.md,.markdown,.jpg,.jpeg,.png,.mp3"
                      aria-required="true"
                      onChange={(event) => {
                        const next = event.currentTarget.files?.[0];
                        setFile(next);
                        if (next && !title)
                          setTitle(next.name.replace(/\.[^.]+$/, '').slice(0, 160));
                      }}
                    />
                  </label>
                )}
                <label>
                  Title
                  <input
                    value={title}
                    maxLength={160}
                    required
                    onChange={(event) => setTitle(event.target.value)}
                  />
                </label>
                <label>
                  Category
                  <select value={category} onChange={(e) => setCategory(e.target.value)}>
                    {Object.entries(categories).map(([k, v]) => (
                      <option value={k} key={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            ) : (
              <h3>{editing.title}</h3>
            )}
            <fieldset className="sm-lessons">
              <legend>
                Linked lessons <span>Optional</span>
              </legend>
              {selected.length > 0 && (
                <ul className="sm-selected" aria-label="Selected lessons">
                  {selected.map((id) => (
                    <li key={id}>
                      <button
                        type="button"
                        aria-label={'Remove lesson ' + (lessons.get(id) ?? id)}
                        onClick={() => setSelected((ids) => ids.filter((value) => value !== id))}
                      >
                        {lessons.get(id) ?? id} <span aria-hidden="true">×</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <input
                type="search"
                aria-label="Find a lesson"
                placeholder="Find a lesson by date or status"
                value={lessonQuery}
                onChange={(event) => setLessonQuery(event.target.value)}
              />
              {visibleLessons.length ? (
                <ul
                  className="sm-results"
                  aria-label={query ? 'Matching lessons' : 'Recent lessons'}
                >
                  {visibleLessons.map((lesson) => (
                    <li key={lesson.id}>
                      <button
                        type="button"
                        onClick={() => setSelected((ids) => [...ids, lesson.id])}
                      >
                        <span>{lessons.get(lesson.id)}</span>
                        <small>{lesson.status.replaceAll('_', ' ')}</small>
                        <span aria-hidden="true">+</span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <small role="status">
                  {query ? 'No matching lessons.' : 'No other lessons to link.'}
                </small>
              )}
              {matchingLessons.length > visibleLessons.length && (
                <small>
                  {query
                    ? 'Narrow the search to see more matches.'
                    : 'Showing recent lessons. Search to find an older one.'}
                </small>
              )}
            </fieldset>
            <small>
              {editing === 'new'
                ? 'Visible to this learner as soon as you add it.'
                : 'Clearing all lessons keeps this item in Materials.'}
            </small>
            <div className="sm-line">
              <button
                type="button"
                onClick={() => {
                  setEditing(undefined);
                  setError('');
                }}
              >
                Cancel
              </button>
              <button type="submit" className="sm-primary">
                {saving
                  ? 'Saving…'
                  : editing === 'new'
                    ? kind === 'link'
                      ? 'Add link'
                      : 'Add file'
                    : 'Save links'}
              </button>
            </div>
          </fieldset>
        </form>
      )}
      {data && !editing && data.materials.length === 0 && <p>No materials yet.</p>}
      {data?.materials.map((m) => (
        <article key={m.id} className="sm-line">
          <div>
            <strong>{m.title}</strong>
            <small>
              {categories[m.category]} · {m.url ? new URL(m.url).hostname : m.format.toUpperCase()}{' '}
              · {date(m.createdAt)}
            </small>
            <small>
              {m.lessonIds.length
                ? m.lessonIds.map((id) => lessons.get(id)).join(' · ')
                : 'Standalone'}
            </small>
          </div>
          {!editing && (
            <button type="button" onClick={() => edit(m)}>
              Edit links
            </button>
          )}
        </article>
      ))}
    </section>
  );
}
