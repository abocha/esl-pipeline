import { readFileSync } from 'node:fs';

import { expect, it } from 'vitest';

import { renderTutorIncomeInfographic } from '../src/application/tutor-income-infographic.js';

const fixture = JSON.parse(
  readFileSync(
    new URL('./fixtures/business-cash-flow-report.synthetic.json', import.meta.url),
    'utf8',
  ),
);

it('presents “сделай инфографику по моим доходам в ESL” using a synthetic report', () => {
  const html = renderTutorIncomeInfographic(fixture);
  expect(html).toContain('<html lang="ru">');
  expect(html).toContain('2026-05-01 — 2026-05-31 · Asia/Ho_Chi_Minh');
  expect(html).toContain('120,00 USD');
  expect(html).toContain('50,00 EUR');
  expect(html).toContain('Суммы могут отличаться от раздела Business.');
  expect(html).toContain('90,00 USD');
  expect(html).toContain('grid-column:4;');
  expect(html).toContain('30,00 USD по ставке рабочего пространства.');
  expect(html).toContain('<dt>Покрыто кредитами</dt><dd>2</dd>');
  expect(html).toContain('<dt>Без покрытия</dt><dd>1</dd>');
  expect(html).toContain('<dt>Первое занятие без покрытия</dt><dd>2026-05-09</dd>');
  expect(html).toContain('Сумма и дата возможного пополнения неизвестны.');
  expect(html).not.toContain(fixture.workspaceId);
  expect(html).not.toContain(fixture.creditProjection.students[0].studentId);
  expect(html).not.toContain(fixture.creditProjection.students[0].firstUncoveredLesson.id);
  expect(html).not.toContain('<script');
});

it('distinguishes an empty historical period from an unknown rate and top-up', () => {
  const html = renderTutorIncomeInfographic({
    ...fixture,
    cashReceived: [{ currency: 'USD', amountMinor: 0 }],
    dailyCashReceived: [],
    taughtValue: { currency: 'USD', amountMinor: null },
    creditProjection: {
      ...fixture.creditProjection,
      students: [{ ...fixture.creditProjection.students[0], unknownChargeLessons: 1 }],
    },
  });
  expect(html).toContain('Поступлений за этот период нет.');
  expect(html).toContain('Ставка не задана.');
  expect(html).toContain('Если за другие занятия спишутся кредиты, они могут закончиться раньше.');
  expect(html).toContain('<dt>Без покрытия</dt><dd>1</dd>');
  expect(html).toContain('Сумма и дата возможного пополнения неизвестны.');
});
