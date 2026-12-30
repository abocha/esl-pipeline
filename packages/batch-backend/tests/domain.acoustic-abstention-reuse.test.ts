import { describe, expect, it, vi } from 'vitest';

const queryMock = vi.fn();

vi.mock('../src/infrastructure/db.js', () => ({
  withPgClient: async <T>(work: (client: { query: typeof queryMock }) => Promise<T>) =>
    work({ query: queryMock }),
}));

import {
  AcousticAnalysisError,
  analyzeJobVoices,
} from '../src/application/acoustic-job-analysis.js';
import { findReusableAcousticAbstention } from '../src/domain/acoustic-attempt-repository.js';
import {
  ACOUSTIC_ABSTENTION_REASONS,
  ACOUSTIC_JOB_ELEVENLABS_PROFILE,
} from '../src/domain/acoustic-job-profile.js';
import { ACOUSTIC_WORKER_PROFILE } from '../src/infrastructure/acoustic-job-api.js';
import { FAKE_TARGET } from './support/fake-acoustic-cloud.js';

describe('acoustic abstention reuse (pure unit)', () => {
  it('scopes the reusable abstention query by workspace, audio fingerprint, preparation version, route, image, worker profile, and clean abstention facts', async () => {
    queryMock.mockReset().mockResolvedValueOnce({
      rows: [
        {
          attempt_id: 'a'.repeat(40),
          run_id: '11111111-1111-4111-8111-111111111111',
          recording_id: '22222222-2222-4222-8222-222222222222',
          reason: 'no_pair',
        },
      ],
    });

    const sha256 = 'c'.repeat(64);
    const match = await findReusableAcousticAbstention({
      workspaceId: '33333333-3333-4333-8333-333333333333',
      sha256,
      audioTopology: 'mixed_recording',
      mediaPreparationVersion: 'v1',
      provider: 'elevenlabs',
      requestProfile: ACOUSTIC_JOB_ELEVENLABS_PROFILE,
      image: FAKE_TARGET.image,
      workerProfile: ACOUSTIC_WORKER_PROFILE,
      excludeRunId: '44444444-4444-4444-8444-444444444444',
    });

    expect(match).toEqual({
      attemptId: 'a'.repeat(40),
      runId: '11111111-1111-4111-8111-111111111111',
      recordingId: '22222222-2222-4222-8222-222222222222',
      reason: 'no_pair',
    });

    expect(queryMock).toHaveBeenCalledTimes(1);
    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('r.workspace_id = $1');
    expect(sql).toContain('tr.workspace_id = r.workspace_id');
    expect(sql).toContain('r.sha256 = $2');
    expect(sql).toContain('r.audio_topology = $3');
    expect(sql).toContain('r.media_preparation_version IS NOT DISTINCT FROM $4');
    expect(sql).toContain("tr.state = 'failed'");
    expect(sql).toContain("tr.error_code = 'speakers_not_separated'");
    expect(sql).toContain('tr.submission_slots_reserved = 0');
    expect(sql).toContain("a.target->>'image' = $7");
    expect(sql).toContain("a.target->>'profile' = $8");
    expect(sql).toContain("a.verdict = 'abstained'");
    expect(sql).toContain("a.terminal->>'platformSucceeded' = 'true'");
    expect(sql).toContain("a2.verdict = 'succeeded'");
    expect(sql).not.toContain('a.audio_sha256');
    expect(params).toEqual([
      '33333333-3333-4333-8333-333333333333',
      sha256,
      'mixed_recording',
      'v1',
      'elevenlabs',
      ACOUSTIC_JOB_ELEVENLABS_PROFILE,
      FAKE_TARGET.image,
      ACOUSTIC_WORKER_PROFILE,
      '44444444-4444-4444-8444-444444444444',
      [...ACOUSTIC_ABSTENTION_REASONS],
    ]);
  });

  it('short-circuits analyzeJobVoices before touching the GPU slot or cloud API when a matching abstention exists', async () => {
    // listAcousticAttemptsForRun returns no attempts for this new run.
    queryMock.mockReset().mockResolvedValueOnce({ rows: [] });
    const createApi = vi.fn();
    const findReusableAbstention = vi.fn().mockResolvedValueOnce({
      attemptId: 'b'.repeat(40),
      runId: '11111111-1111-4111-8111-111111111111',
      recordingId: '22222222-2222-4222-8222-222222222222',
      reason: 'ambiguous' as const,
    });

    const caught = await analyzeJobVoices(
      {
        settings: {
          target: FAKE_TARGET,
          credentialsFile: 'unused',
          dailyLaunchLimit: 50,
        },
        runId: '55555555-5555-4555-8555-555555555555',
        claimToken: '66666666-6666-4666-8666-666666666666',
        storage: {} as never,
        uri: 'local://recordings/audio.mp3',
        sha256: 'd'.repeat(64),
        bytes: 1024,
        signal: new AbortController().signal,
        reuseScope: {
          workspaceId: '33333333-3333-4333-8333-333333333333',
          audioTopology: 'mixed_recording',
          mediaPreparationVersion: 'v1',
          provider: 'elevenlabs',
          requestProfile: ACOUSTIC_JOB_ELEVENLABS_PROFILE,
        },
      },
      { createApi, findReusableAbstention },
    ).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(AcousticAnalysisError);
    expect(caught).toMatchObject({ reason: 'abstained_ambiguous' });

    expect(findReusableAbstention).toHaveBeenCalledWith({
      workspaceId: '33333333-3333-4333-8333-333333333333',
      sha256: 'd'.repeat(64),
      audioTopology: 'mixed_recording',
      mediaPreparationVersion: 'v1',
      provider: 'elevenlabs',
      requestProfile: ACOUSTIC_JOB_ELEVENLABS_PROFILE,
      image: FAKE_TARGET.image,
      workerProfile: ACOUSTIC_WORKER_PROFILE,
      excludeRunId: '55555555-5555-4555-8555-555555555555',
    });
    expect(createApi).not.toHaveBeenCalled();
    // Only listAcousticAttemptsForRun queried DB; beginAcousticAttempt was never called.
    expect(queryMock).toHaveBeenCalledTimes(1);
  });
});
