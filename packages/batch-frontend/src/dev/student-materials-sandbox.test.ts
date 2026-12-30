import { expect, it } from 'vitest';

import { createStudentMaterialsSandbox } from './student-materials-sandbox';

const path = '/students/student-alex/materials';
type Library = {
  materials: { id: string; title: string; lessonIds: string[] }[];
  lessons: { id: string }[];
};

function upload(file: File, lessonIds: string[] = []) {
  const body = new FormData();
  body.append('metadata', JSON.stringify({ title: 'Notes', category: 'other', lessonIds }));
  body.append('file', file);
  return body;
}

it('applies the backend rules to in-memory materials', async () => {
  const sandbox = createStudentMaterialsSandbox();
  const list = async () => (await sandbox('get', path, undefined))?.data as Library;
  const { lessons, materials } = await list();
  const link = (url: string, lessonIds: string[] = []) =>
    JSON.stringify({ title: 'Site', category: 'reference', lessonIds, url });

  expect((await sandbox('post', path, link('http://example.test/')))?.status).toBe(400);
  expect(
    (await sandbox('post', path, link('https://learner.eslpipeline.com/worksheet/a')))?.status,
  ).toBe(400);
  expect((await sandbox('post', path, link('https://example.test/', ['other'])))?.status).toBe(404);
  expect((await sandbox('post', path, upload(new File(['text'], 'Fake.pdf'))))?.status).toBe(415);
  expect((await list()).materials).toHaveLength(materials.length);

  const saved = await sandbox('post', path, upload(new File(['text'], 'a.txt'), [lessons[0]!.id]));
  expect(saved?.status).toBe(201);
  const { id } = (await list()).materials[0]!;
  await sandbox('put', `${path}/${id}/lessons`, JSON.stringify({ lessonIds: [] }));
  expect((await list()).materials[0]).toMatchObject({ title: 'Notes', lessonIds: [] });
  expect(await sandbox('get', '/students/student-alex', undefined)).toBeUndefined();
});

it('rehearses each failure once, in order', async () => {
  const sandbox = createStudentMaterialsSandbox({ failures: true });
  const get = async () => {
    const result = await sandbox('get', path, undefined);
    return (result?.data as Library | undefined)?.materials.length ?? result?.status;
  };
  const save = async () => (await sandbox('post', path, upload(new File(['x'], 'a.txt'))))?.status;
  const seeded = 9;
  expect([await get(), await get()]).toEqual([503, seeded]);
  // Stored, but neither the response nor the next list request arrives.
  expect([await save(), await get(), await get()]).toEqual([0, 503, seeded + 1]);
  // Stored late, after the list has already been checked once.
  expect([await save(), await get(), await get()]).toEqual([0, seeded + 1, seeded + 2]);
  expect([await save(), await get(), await get()]).toEqual([201, 503, seeded + 3]);
  // A repeated create with the same key answers again without adding another copy.
  const keyed = () => sandbox('post', path, upload(new File(['y'], 'b.txt')), 'key');
  const first = await keyed();
  expect(await keyed()).toEqual(first);
  expect(await get()).toBe(seeded + 4);
});
