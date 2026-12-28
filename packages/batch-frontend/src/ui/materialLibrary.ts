import type { StudentMaterial } from './studentPortalData';

export type MaterialQuery = {
  search: string;
  category: '' | StudentMaterial['category'];
  source: '' | 'file' | 'link';
  order: 'new' | 'old' | 'name';
};

export const allMaterials: MaterialQuery = { search: '', category: '', source: '', order: 'new' };

export function categoryNames(en: boolean): Record<StudentMaterial['category'], string> {
  return {
    reference: en ? 'Reference' : 'Памятка',
    practice: en ? 'Optional practice' : 'Дополнительная практика',
    other: en ? 'Other' : 'Другое',
  };
}

/** The website for a link, or the file type. */
export function materialSource(material: StudentMaterial): string {
  return material.url ? new URL(material.url).hostname : material.format.toUpperCase();
}

export function queryMaterials(
  items: StudentMaterial[],
  { search, category, source, order }: MaterialQuery,
  en: boolean,
  extraText: (material: StudentMaterial) => string = () => '',
): StudentMaterial[] {
  const names = categoryNames(en);
  const text = search.trim().toLocaleLowerCase();
  const visible = items.filter(
    (m) =>
      (!source || source === (m.url ? 'link' : 'file')) &&
      (!category || m.category === category) &&
      [m.title, names[m.category], m.url ?? m.format, extraText(m)]
        .join(' ')
        .toLocaleLowerCase()
        .includes(text),
  );
  return visible.sort(
    order === 'name'
      ? (a, b) => a.title.localeCompare(b.title, en ? 'en' : 'ru', { numeric: true })
      : (a, b) => (order === 'old' ? 1 : -1) * (Date.parse(a.createdAt) - Date.parse(b.createdAt)),
  );
}
