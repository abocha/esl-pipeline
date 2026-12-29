import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';

import type { StudentLessonDto } from '@esl-pipeline/contracts';

import apiClient from '../../utils/api-client';
import { LessonMaterials } from './LessonMaterials';

vi.mock('../../utils/api-client', async (original) => ({
  ...(await original<typeof import('../../utils/api-client')>()),
  default: { get: vi.fn() },
}));

const material = (title: string, lessonIds: string[]) => ({
  id: title,
  title,
  lessonIds,
  format: 'pdf',
  url: null,
  category: 'reference',
  createdAt: '2026-01-01T00:00:00Z',
});

it('shows only the materials linked to this exact lesson', async () => {
  vi.mocked(apiClient.get).mockResolvedValue({
    data: {
      materials: [
        material('This lesson', ['lesson-a', 'lesson-b']),
        material('Another lesson', ['lesson-b']),
        material('Unlinked', []),
      ],
    },
  });
  render(
    <LessonMaterials
      lesson={{ id: 'lesson-a', studentId: 'alex' } as StudentLessonDto}
      onLeave={vi.fn()}
    />,
    { wrapper: MemoryRouter },
  );
  expect(await screen.findByText('This lesson')).toBeTruthy();
  expect(screen.queryByText('Another lesson')).toBeNull();
  expect(screen.queryByText('Unlinked')).toBeNull();
});
