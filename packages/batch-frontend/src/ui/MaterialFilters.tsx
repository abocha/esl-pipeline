import { Search } from 'lucide-react';

import { categoryNames, type MaterialQuery } from './materialLibrary';

/** Search, category, type and order controls shared by the learner and tutor libraries. */
export function MaterialFilters({
  value,
  onChange,
  en,
}: {
  value: MaterialQuery;
  onChange: (value: MaterialQuery) => void;
  en: boolean;
}) {
  return (
    <div className="sp-material-filters">
      <label className="sp-find">
        <Search size={17} aria-hidden="true" />
        <input
          type="search"
          aria-label={en ? 'Search materials' : 'Поиск материалов'}
          placeholder={en ? 'Search materials' : 'Поиск материалов'}
          value={value.search}
          onChange={(e) => onChange({ ...value, search: e.target.value })}
        />
      </label>
      <select
        aria-label={en ? 'Category' : 'Категория'}
        value={value.category}
        onChange={(e) =>
          onChange({ ...value, category: e.target.value as MaterialQuery['category'] })
        }
      >
        <option value="">{en ? 'All categories' : 'Все категории'}</option>
        {Object.entries(categoryNames(en)).map(([id, name]) => (
          <option value={id} key={id}>
            {name}
          </option>
        ))}
      </select>
      <select
        aria-label={en ? 'Source' : 'Тип материала'}
        value={value.source}
        onChange={(e) => onChange({ ...value, source: e.target.value as MaterialQuery['source'] })}
      >
        <option value="">{en ? 'All types' : 'Все типы'}</option>
        <option value="file">{en ? 'Files' : 'Файлы'}</option>
        <option value="link">{en ? 'Links' : 'Ссылки'}</option>
      </select>
      <select
        aria-label={en ? 'Sort by' : 'Сортировка'}
        value={value.order}
        onChange={(e) => onChange({ ...value, order: e.target.value as MaterialQuery['order'] })}
      >
        <option value="new">{en ? 'Newest first' : 'Сначала новые'}</option>
        <option value="old">{en ? 'Oldest first' : 'Сначала старые'}</option>
        <option value="name">{en ? 'Title' : 'По названию'}</option>
      </select>
    </div>
  );
}
