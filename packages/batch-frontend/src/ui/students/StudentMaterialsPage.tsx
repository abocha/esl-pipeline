import { useEffect, useState, type FormEvent } from 'react';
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
        <form onSubmit={save}>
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
                  <label>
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
              <legend>Linked lessons (optional)</legend>
              {data.lessons.length === 0 && <span>No lessons yet</span>}
              {data.lessons.map((l) => (
                <label key={l.id}>
                  <input
                    type="checkbox"
                    checked={selected.includes(l.id)}
                    onChange={(e) =>
                      setSelected(
                        e.target.checked
                          ? [...selected, l.id]
                          : selected.filter((id) => id !== l.id),
                      )
                    }
                  />
                  {lessons.get(l.id)} · {l.status.replaceAll('_', ' ')}
                </label>
              ))}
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
