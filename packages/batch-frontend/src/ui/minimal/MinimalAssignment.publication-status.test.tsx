// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it } from 'vitest';

import type { JobStatus } from '../../utils/api';
import {
  testAct as act,
  testApi as api,
  testExpect as expect,
  makeAssignmentSession,
  makeJobStatus,
  openAdvancedActions,
  renderPreviewReadyAssignment,
  testScreen as screen,
  setupMinimalAssignmentTest,
  testVi as vi,
} from './MinimalAssignment.test-harness';

const htmlUrl = 'https://example.test/handout';

function expectPublished(submissions = 1) {
  expect(screen.getByRole('heading', { name: 'Published assignment' })).toBeTruthy();
  const link = screen.getByRole('link', { name: /Open shared assignment/i });
  expect(link.getAttribute('href')).toBe(htmlUrl);
  expect(link.classList.contains('minimal-primary')).toBe(true);
  expect(screen.queryByRole('heading', { name: 'Preview before you share' })).toBeNull();
  const preview = screen.getByRole('button', { name: /^(Refresh preview|Preview assignment)$/i });
  expect(preview.classList.contains('minimal-guided-button')).toBe(false);
  expect(
    screen.queryByText(
      /Publishing assignment|status is unavailable|link is unavailable|old failure|retry lost/i,
    ),
  ).toBeNull();
  expect(screen.queryByRole('button', { name: /Retry publication/i })).toBeNull();
  expect(api.shareAssignmentSession).toHaveBeenCalledTimes(submissions);
}

async function startShare(delayResponse = false) {
  const { user } = await renderPreviewReadyAssignment();
  expect(screen.getByRole('heading', { name: 'Preview before you share' })).toBeTruthy();
  const base = await api.fetchAssignmentSession('session-resumed');
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let queued!: JobStatus;
  vi.mocked(api.shareAssignmentSession).mockImplementationOnce(async (id, request) => {
    const session = makeAssignmentSession({
      ...base,
      confirmedStep: 'share',
      revision: request.expectedRevision + 2,
      shareJobId: request.requestId,
    });
    queued = makeJobStatus({ jobId: request.requestId, assignmentSessionId: id, state: 'queued' });
    vi.mocked(api.fetchAssignmentSession).mockResolvedValue(session);
    if (delayResponse) await pending;
    return { session, job: queued };
  });
  await user.click(screen.getByRole('button', { name: /Share assignment/i }));
  return { queued, finish, user };
}

async function focus() {
  await act(async () => {
    globalThis.dispatchEvent(new Event('focus'));
  });
}

describe('Publication status ordering', () => {
  beforeEach(() => {
    setupMinimalAssignmentTest();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('retains the published link when the original queued Share response arrives after focus', async () => {
    const { queued, finish } = await startShare(true);
    vi.mocked(api.getJobStatus).mockResolvedValue({ ...queued, state: 'succeeded', htmlUrl });
    await focus();
    expectPublished();
    await act(async () => {
      finish();
    });
    expectPublished();
  });

  it('accepts success when the queued response replaces an equivalent session during the job read', async () => {
    const { queued, finish } = await startShare(true);
    const session = await api.fetchAssignmentSession('session-resumed');
    vi.mocked(api.fetchAssignmentSession).mockResolvedValueOnce(structuredClone(session));
    let complete!: (value: JobStatus) => void;
    vi.mocked(api.getJobStatus).mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    await focus();
    await act(async () => {
      finish();
    });
    expect(screen.getByText(/Publishing assignment/i)).toBeTruthy();
    await act(async () => {
      complete({ ...queued, state: 'succeeded', htmlUrl });
    });
    expectPublished();
  });

  it('accepts a missing link from a later success only for the displayed assignment and job', async () => {
    const { queued } = await startShare();
    const published = { ...queued, state: 'succeeded' as const, htmlUrl };
    vi.mocked(api.getJobStatus)
      .mockResolvedValueOnce({ ...published, htmlUrl: null })
      .mockResolvedValueOnce({ ...published, assignmentSessionId: 'unrelated' })
      .mockResolvedValueOnce({ ...published, jobId: 'unrelated' })
      .mockResolvedValueOnce(published);
    await focus();
    expect(screen.getByText(/link is unavailable/i)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Published assignment' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Preview before you share' })).toBeNull();
    await focus();
    await focus();
    expect(screen.queryByRole('link', { name: /Open shared assignment/i })).toBeNull();
    await focus();
    expectPublished();
  });

  it.each(['running', 'failed', 'succeeded', 'offline'] as const)(
    'keeps live success when an earlier focus read returns %s without the link',
    async (state) => {
      const { queued } = await startShare();
      const onEvent = vi.mocked(api.subscribeToJobEvents).mock.calls.at(-1)![0];
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      vi.mocked(api.getJobStatus).mockImplementation(async () => {
        await pending;
        if (state === 'offline') throw new Error('offline');
        return { ...queued, state, htmlUrl: null };
      });
      vi.useFakeTimers();
      await focus();
      expect(api.getJobStatus).toHaveBeenCalledWith(queued.jobId);
      await act(async () => {
        onEvent({
          type: 'job_state_changed',
          jobId: queued.jobId,
          state: 'succeeded',
          payload: { htmlUrl },
        });
      });
      expectPublished();
      await act(async () => {
        finish();
        await vi.advanceTimersByTimeAsync(1_250);
      });
      expectPublished();
    },
  );

  it('retains fallback polling success against an outstanding focus read', async () => {
    const { queued } = await startShare();
    const subscription = vi.mocked(api.subscribeToJobEvents).mock.calls.at(-1)![1]!;
    let finish!: (value: JobStatus) => void;
    vi.mocked(api.getJobStatus)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce({ ...queued, state: 'succeeded', htmlUrl });
    vi.useFakeTimers();
    await focus();
    await act(async () => {
      subscription.onError!(new Event('error'));
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expectPublished();
    await act(async () => {
      finish({ ...queued, state: 'running' });
    });
    expectPublished();
  });

  it.each(['queued', 'lost'] as const)(
    'allows a failed root to retry, then preserves focus success against its late %s response',
    async (outcome) => {
      const { queued, user } = await startShare();
      const session = await api.fetchAssignmentSession('session-resumed');
      const onEvent = vi.mocked(api.subscribeToJobEvents).mock.calls.at(-1)![0];
      await act(async () => {
        onEvent({
          type: 'job_state_changed',
          jobId: queued.jobId,
          state: 'failed',
          payload: { error: 'old failure' },
        });
      });
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      vi.mocked(api.shareAssignmentSession).mockImplementationOnce(async () => {
        await pending;
        if (outcome === 'lost') throw new Error('retry lost');
        return { session, job: queued };
      });
      await user.click(screen.getByRole('button', { name: /Retry publication/i }));
      expect(api.shareAssignmentSession).toHaveBeenLastCalledWith(session.id, {
        expectedRevision: session.revision,
        requestId: queued.jobId,
      });
      vi.mocked(api.getJobStatus)
        .mockResolvedValueOnce({ ...queued, state: 'succeeded', htmlUrl })
        .mockResolvedValueOnce({ ...queued, state: 'failed', error: 'old failure' });
      await focus();
      expectPublished(2);
      await act(async () => {
        finish();
      });
      expectPublished(2);
    },
  );

  it('does not carry a delayed publication into a new assignment', async () => {
    const { queued, finish, user } = await startShare(true);
    vi.mocked(api.getJobStatus).mockResolvedValue({ ...queued, state: 'succeeded', htmlUrl });
    await focus();
    expectPublished();
    await user.click(screen.getByRole('button', { name: /Start another assignment/i }));
    await act(async () => {
      finish();
    });
    expect(screen.getByRole('button', { name: /Start new assignment/i })).toBeTruthy();
    expect(new URL(globalThis.location.href).searchParams.has('jobId')).toBe(false);
    expect(screen.queryByRole('link', { name: /Open shared assignment/i })).toBeNull();
  });

  it('keeps the explicitly selected rerun when a root status read finishes late', async () => {
    const { queued, user } = await startShare();
    const published = { ...queued, state: 'succeeded' as const, htmlUrl };
    vi.mocked(api.getJobStatus).mockResolvedValueOnce(published);
    await focus();
    expectPublished();
    let finish!: (value: JobStatus) => void;
    vi.mocked(api.getJobStatus).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await focus();
    vi.mocked(api.rerunJob).mockResolvedValueOnce({
      success: true,
      jobId: 'child',
      message: 'Rerun queued',
      actionType: 'rerun',
    });
    vi.mocked(api.getJobStatus).mockResolvedValueOnce({
      ...queued,
      jobId: 'child',
      sourceJobId: queued.jobId,
    });
    openAdvancedActions();
    await user.click(screen.getByRole('button', { name: /Republish published version/i }));
    expect(screen.getByText(/Publishing assignment/i)).toBeTruthy();
    await act(async () => {
      finish(published);
    });
    expect(screen.getByText(/Publishing assignment/i)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Open shared assignment/i })).toBeNull();
    expect(new URL(globalThis.location.href).searchParams.get('jobId')).toBe('child');
  });
});
