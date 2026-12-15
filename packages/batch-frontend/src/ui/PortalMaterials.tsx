import { ArrowLeft, ChevronRight, Download } from 'lucide-react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import { MaterialPreview } from './MaterialPreview';
import type { Home, Lesson, StudentMaterial } from './studentPortalData';

type Props = { home: Home; en: boolean; label: (l: Lesson) => string };
function categoryNames(en: boolean) {
  return {
    reference: en ? 'Reference' : 'Памятка',
    practice: en ? 'Optional practice' : 'Дополнительная практика',
    other: en ? 'Other' : 'Другое',
  };
}
function MaterialRows({ items, en }: { items: StudentMaterial[]; en: boolean }) {
  const names = categoryNames(en);
  return (
    <ul>
      {items.map((m) => (
        <li key={m.id}>
          <Link className="sp-material" to={'/portal?tab=materials&item=' + m.id}>
            <span>
              <strong>{m.title}</strong>
              <small>
                {names[m.category]} · {m.url ? new URL(m.url).hostname : m.format.toUpperCase()} ·{' '}
                {new Date(m.createdAt).toLocaleDateString(en ? 'en-GB' : 'ru-RU')}
              </small>
            </span>
            <ChevronRight size={18} aria-hidden="true" />
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function LessonMaterials({
  items,
  en,
  lessonId,
}: {
  items: StudentMaterial[];
  en: boolean;
  lessonId: string;
}) {
  const matching = items.filter((m) => m.lessonIds.includes(lessonId));
  if (!matching.length) return null;
  return (
    <section>
      <h2>{en ? 'Materials' : 'Материалы'}</h2>
      <MaterialRows en={en} items={matching} />
    </section>
  );
}

export function PortalMaterials({ home, en, label }: Props) {
  const [params] = useSearchParams();
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [source, setSource] = useState('');
  const [order, setOrder] = useState('new');
  const item = params.get('item');
  const names = categoryNames(en);
  const heading = en ? 'Materials' : 'Материалы';
  const items = home.materials ?? [];
  if (item) {
    const m = items.find((material) => material.id === item);
    const linked = home.lessons.filter((l) => m?.lessonIds.includes(l.id));
    return (
      <>
        <Link className="sp-back" to="/portal?tab=materials">
          <ArrowLeft size={16} aria-hidden="true" />
          {heading}
        </Link>
        {!m ? (
          <p role="alert">{en ? 'Material unavailable.' : 'Материал недоступен.'}</p>
        ) : (
          <>
            <h1>{m.title}</h1>
            <section>
              <h2>{names[m.category]}</h2>
              {!m.url && <MaterialPreview key={m.id} material={m} en={en} />}
              {m.url ? (
                <a className="sp-sheet" target="_blank" rel="noopener noreferrer" href={m.url}>
                  {en ? 'Open' : 'Открыть'} {new URL(m.url).hostname} ↗
                </a>
              ) : (
                <a
                  className="sp-sheet"
                  href={'/api/student/materials/' + m.id + '/file'}
                  download={m.title + '.' + m.format}
                >
                  <Download size={16} aria-hidden="true" /> {en ? 'Download' : 'Скачать'}{' '}
                  {m.format.toUpperCase()}
                </a>
              )}
            </section>
            {linked.length > 0 && (
              <section>
                <h2>{en ? 'Linked lessons' : 'Связанные уроки'}</h2>
                <ul>
                  {linked.map((l) => (
                    <li key={l.id}>
                      <Link className="sp-lesson" to={'/portal/lessons/' + l.id}>
                        {label(l)}
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </>
    );
  }
  const query = search.trim().toLocaleLowerCase();
  const visible = items.filter(
    (m) =>
      (!source || source === (m.url ? 'link' : 'file')) &&
      (!category || m.category === category) &&
      (m.title + ' ' + names[m.category] + ' ' + (m.url ?? m.format))
        .toLocaleLowerCase()
        .includes(query),
  );
  if (order === 'name')
    visible.sort((a, b) => a.title.localeCompare(b.title, en ? 'en' : 'ru', { numeric: true }));
  else
    visible.sort(
      (a, b) => (order === 'old' ? 1 : -1) * (Date.parse(a.createdAt) - Date.parse(b.createdAt)),
    );
  return (
    <>
      <h1>{heading}</h1>
      <section>
        {items.length === 0 ? (
          <p>{en ? 'No materials yet.' : 'Материалов пока нет.'}</p>
        ) : (
          <>
            <div className="sp-material-filters">
              <input
                type="search"
                aria-label={en ? 'Search materials' : 'Поиск материалов'}
                placeholder={en ? 'Search materials' : 'Поиск материалов'}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <select
                aria-label={en ? 'Category' : 'Категория'}
                value={category}
                onChange={(e) => setCategory(e.target.value)}
              >
                <option value="">{en ? 'All categories' : 'Все категории'}</option>
                {Object.entries(names).map(([id, name]) => (
                  <option value={id} key={id}>
                    {name}
                  </option>
                ))}
              </select>
              <select
                aria-label={en ? 'Source' : 'Тип материала'}
                value={source}
                onChange={(e) => setSource(e.target.value)}
              >
                <option value="">{en ? 'All types' : 'Все типы'}</option>
                <option value="file">{en ? 'Files' : 'Файлы'}</option>
                <option value="link">{en ? 'Links' : 'Ссылки'}</option>
              </select>
              <select
                aria-label={en ? 'Sort by' : 'Сортировка'}
                value={order}
                onChange={(e) => setOrder(e.target.value)}
              >
                <option value="new">{en ? 'Newest first' : 'Сначала новые'}</option>
                <option value="old">{en ? 'Oldest first' : 'Сначала старые'}</option>
                <option value="name">{en ? 'Title' : 'По названию'}</option>
              </select>
            </div>
            {visible.length ? (
              <MaterialRows items={visible} en={en} />
            ) : (
              <p role="status">{en ? 'No matches.' : 'Ничего не найдено.'}</p>
            )}
          </>
        )}
      </section>
    </>
  );
}
