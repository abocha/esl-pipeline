import { expect, it } from 'vitest';

import { bookingPreview } from './booking-preview';
import type { Policy } from './LearnerBookingSettings';

const rules: Policy['rules'] = {
  weekly: [{ weekday: 2, start: '09:00', end: '13:00' }],
  overrides: [],
  duration: 50,
  buffer: 10,
  limit: 1,
  horizon: 2,
  notice: 2,
  move: 12,
  cancel: 12,
  lateCharge: false,
  noShowCharge: false,
};

it('applies notice inclusively and replaces weekly hours before grouping by learner date', () => {
  const now = Date.parse('2026-12-29T01:00Z');
  const draft = {
    ...rules,
    overrides: [{ date: '2026-12-29', ranges: [{ start: '09:00', end: '11:50' }] }],
  };
  const preview = bookingPreview(draft, 'Asia/Bangkok', 'America/Los_Angeles', now);
  expect(preview.opening).toBe('2026-12-28');
  expect(preview.slots).toEqual([
    '2026-12-29T03:00:00.000Z',
    '2026-12-29T03:30:00.000Z',
    '2026-12-29T04:00:00.000Z',
  ]);
  expect(preview.explain('2026-12-28').map((row) => row.date)).toEqual([
    '2026-12-28',
    '2026-12-29',
  ]);
  expect(preview.explain('2026-12-29')[0]?.otherDates).toEqual(['2026-12-28']);
  const closed = { ...rules, overrides: [{ date: '2026-12-29', ranges: [] }] };
  expect(bookingPreview(closed, 'Asia/Bangkok', 'UTC', now).slots).toEqual([]);
});

it('anchors starts to teacher half hours regardless of buffer or UTC offset', () => {
  const draft = {
    ...rules,
    weekly: [{ weekday: 2, start: '16:10', end: '20:00' }],
  };
  for (const buffer of [0, 10, 120]) {
    const preview = bookingPreview(
      { ...draft, buffer },
      'Asia/Kathmandu',
      'America/New_York',
      Date.parse('2026-12-29T00:00Z'),
    );
    expect(preview.slots.map((slot) => slot.slice(11, 16))).toEqual([
      '10:45',
      '11:15',
      '11:45',
      '12:15',
      '12:45',
      '13:15',
    ]);
  }
});

it('skips clock changes, ambiguous endpoints and gaps while retaining safe ranges', () => {
  for (const date of ['2026-03-08', '2026-11-01']) {
    const draft = {
      ...rules,
      notice: 0,
      horizon: 1,
      weekly: [
        { weekday: 0, start: '00:30', end: '03:30' },
        { weekday: 0, start: '01:30', end: '02:30' },
        { weekday: 0, start: '04:00', end: '05:00' },
      ],
      overrides: [{ date: '2026-03-09', ranges: [{ start: '09:00', end: '10:00' }] }],
    };
    const now = Date.parse(date + 'T05:00Z');
    expect(bookingPreview(draft, 'America/New_York', 'UTC', now).slots).toEqual([
      date + (date.endsWith('08') ? 'T08:00:00.000Z' : 'T09:00:00.000Z'),
    ]);
  }
});
