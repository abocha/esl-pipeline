import { isAxiosError } from 'axios';
import { useEffect, useRef, useState } from 'react';

import {
  type AssignmentDraftVersion,
  type RestoreAssignmentDraftVersionRequest,
  serializeAssignmentV1,
} from '@esl-pipeline/contracts';

import { useWorkspaceTimezone } from '../../context/WorkspaceTimezoneContext';
import {
  createPromptPackage,
  fetchDraftVersion,
  fetchDraftVersions,
  restoreDraftVersion,
} from '../../utils/api';
import { formatTutorTime } from '../../utils/tutor-time';
import { StudioV2Dialog } from '../studio-v2/StudioV2Dialog';
import { AssignmentEditor } from './AssignmentEditor';
import './AssignmentHistory.css';

type Base = Pick<RestoreAssignmentDraftVersionRequest, 'expectedRevision' | 'expectedDraft'>;
interface Props {
  busy: boolean;
  setBusy: (busy: boolean) => void;
  sessionId: string;
  recordingId: string | null;
  templateId: string;
  base: Base;
  blocked: string | null;
  onRestored: (result: Awaited<ReturnType<typeof restoreDraftVersion>>) => Promise<void>;
  onClose: () => void;
}

function VersionLabel({ version }: { version: AssignmentDraftVersion }) {
  const timezone = useWorkspaceTimezone();
  const details = [
    version.model,
    !version.available && 'Unavailable',
    version.source === 'different' && 'Different lesson source',
    version.source === 'changed' && 'Transcript changed',
    version.source === 'unverified' && 'Transcript revision unknown',
    version.context === 'changed' && 'Teaching context changed',
    version.context === 'unconfirmed' && 'Context unconfirmed',
  ].filter(Boolean);
  return (
    <span>
      <strong>Version {version.number}</strong>
      {' · '}
      {version.origin === 'generated' ? 'Generated' : 'Saved draft'}
      {' · '}
      {formatTutorTime(version.createdAt, timezone ?? 'UTC')}
      {!timezone && ' UTC'}
      {version.current && ' · Current'}
      {details.length > 0 && <small>{details.join(' · ')}</small>}
    </span>
  );
}

function restoreError(error: unknown) {
  const code = isAxiosError(error) && error.response?.data?.code;
  switch (code) {
    case 'assignment_session_revision_conflict':
    case 'artifact_working_conflict':
      return 'This assignment changed in another tab. Refresh to review the latest draft.';
    case 'generation_in_progress':
    case 'generation_result_waiting':
      return 'Check the current generation before using another version.';
    case 'assignment_version_incompatible':
      return 'This version doesn’t fit the current material. Check Teaching context.';
    case 'assignment_version_action_changed':
    case 'assignment_version_unavailable':
    case 'assignment_version_source_changed':
      return 'This version can no longer be used. Reopen History to check available versions.';
    case 'assignment_version_prompt_required':
      return 'Confirm Teaching context before using this version.';
    default:
      if (isAxiosError(error) && error.response && error.response.status < 500)
        return 'This version can’t be used right now. Refresh and check the lesson and teaching context.';
      return 'Couldn’t confirm the restore. Try the same version again or refresh to check the draft.';
  }
}

function Preview({
  versionId,
  base,
  blocked,
  sessionId,
  recordingId,
  templateId,
  onRestored,
  busy,
  setBusy,
  onBack,
}: Omit<Props, 'onClose'> & {
  versionId: string;
  onBack: () => void;
}) {
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof fetchDraftVersion>>>();
  const [error, setError] = useState('');
  const [refused, setRefused] = useState(false);
  const request = useRef<RestoreAssignmentDraftVersionRequest | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    let current = true;
    void fetchDraftVersion(sessionId, versionId).then(
      (result) => {
        if (!current) return;
        if (result.version.id === versionId && result.version.canPreview) setPreview(result);
        else setError('Preview unavailable. Reopen History to check available versions.');
      },
      () => {
        if (current) setError('Couldn’t open this version. Go back and try again.');
      },
    );
    return () => {
      mounted.current = false;
      current = false;
    };
  }, [sessionId, versionId]);

  const version = preview?.version;
  async function restore() {
    if (!version?.action || busy || blocked || refused) return;
    setBusy(true);
    setError('');
    // Keep retries tied to the exact work the teacher saw, even after a lost response.
    request.current ??= { ...base, action: version.action };
    try {
      let result;
      try {
        result = await restoreDraftVersion(sessionId, versionId, request.current);
      } catch (failure) {
        if (
          !mounted.current ||
          version.action !== 'use_as_basis' ||
          !recordingId ||
          !templateId ||
          request.current.promptPackageId ||
          !isAxiosError(failure) ||
          failure.response?.data?.code !== 'assignment_version_prompt_required'
        )
          throw failure;
        const prepared = await createPromptPackage(recordingId, {
          assignmentSessionId: sessionId,
          templateId,
        });
        if (!mounted.current) return;
        request.current = { ...request.current, promptPackageId: prepared.id };
        result = await restoreDraftVersion(sessionId, versionId, request.current);
      }
      if (mounted.current) await onRestored(result);
    } catch (failure) {
      if (isAxiosError(failure) && failure.response) {
        const { status, data } = failure.response;
        // Only ambiguous outcomes are retried against the original base.
        if (status >= 400 && status < 500) setRefused(true);
        if (status === 403 || status === 404 || data?.code === 'assignment_version_source_changed')
          setPreview(undefined);
      }
      setError(restoreError(failure));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="assignment-history__summary">
        <button type="button" className="minimal-secondary" onClick={onBack} disabled={busy}>
          All versions
        </button>
        {version && <VersionLabel version={version} />}
      </div>
      {error && (
        <p className="minimal-error" role="alert">
          {error}
        </p>
      )}
      {!preview && !error && <p role="status">Loading preview…</p>}
      {preview && version && (
        <>
          <div className="assignment-history__preview">
            <AssignmentEditor
              readOnly
              text={serializeAssignmentV1(preview.assignment)}
              validationContext={preview.validationContext}
              onChange={() => {}}
              saveStatus="Read-only preview"
            />
          </div>
          <div className="assignment-history__footer">
            {version.source === 'unverified' && version.context === 'changed' ? (
              <p>
                Preview only. The teaching context changed and the transcript revision is unknown.
              </p>
            ) : (
              version.source === 'unverified' && (
                <p>
                  The transcript may have changed. Check this draft against the lesson before
                  confirming.
                </p>
              )
            )}
            {version.source === 'changed' && <p>Preview only. The transcript has changed.</p>}
            {version.context === 'unconfirmed' && (
              <p>Confirm the source and teaching context before choosing a version.</p>
            )}
            {version.action === 'use_as_basis' && (
              <p>
                This draft used a different teaching context. Check it against the current lesson
                and notes.
              </p>
            )}
            {version.action && !version.current && (
              <>
                <p>
                  {base.expectedDraft && 'Your saved draft stays in History. '}Confirm the new copy
                  before sharing. No AI charge.
                </p>
                {blocked && !busy && <p role="status">{blocked}</p>}
                {version.action === 'use_as_basis' && !templateId && !blocked && (
                  <p role="status">Preparing the current template…</p>
                )}
                <button
                  type="button"
                  className="minimal-primary"
                  disabled={
                    busy ||
                    refused ||
                    Boolean(blocked) ||
                    (version.action === 'use_as_basis' && !templateId)
                  }
                  onClick={restore}
                >
                  {busy
                    ? 'Restoring…'
                    : version.action === 'use_as_basis'
                      ? 'Use as basis for current notes'
                      : 'Use this version'}
                </button>
              </>
            )}
          </div>
        </>
      )}
    </>
  );
}

export function AssignmentHistory(props: Props) {
  const { sessionId, onClose, busy } = props;
  const [versions, setVersions] = useState<AssignmentDraftVersion[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [page, setPage] = useState<{ cursor?: string }>({});
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState<string>();
  useEffect(() => {
    let current = true;
    setLoading(true);
    setFailed(false);
    void fetchDraftVersions(sessionId, page.cursor).then(
      (result) => {
        if (!current) return;
        setVersions((previous) =>
          page.cursor ? [...previous, ...result.versions] : result.versions,
        );
        setNext(result.nextCursor);
        setLoading(false);
      },
      () => {
        if (!current) return;
        setFailed(true);
        setLoading(false);
      },
    );
    return () => {
      current = false;
    };
  }, [sessionId, page]);
  return (
    <StudioV2Dialog
      title="Assignment history"
      wide={Boolean(selected)}
      onClose={onClose}
      closeDisabled={busy}
    >
      <div className="assignment-history">
        {selected ? (
          <Preview {...props} versionId={selected} onBack={() => setSelected(undefined)} />
        ) : (
          <>
            {versions.map((version) => (
              <button
                type="button"
                key={version.id}
                className="assignment-history__row"
                disabled={!version.canPreview}
                onClick={() => setSelected(version.id)}
              >
                <VersionLabel version={version} />
                {version.canPreview && <span>Preview</span>}
              </button>
            ))}
            {loading ? (
              <p role="status">Loading history…</p>
            ) : failed ? (
              <>
                <p role="alert">Couldn’t load assignment history.</p>
                <button
                  type="button"
                  className="minimal-secondary"
                  onClick={() => setPage({ ...page })}
                >
                  Try again
                </button>
              </>
            ) : next ? (
              <button
                type="button"
                className="minimal-secondary"
                onClick={() => setPage({ cursor: next })}
              >
                Show older versions
              </button>
            ) : (
              !versions.length && <p>No saved versions yet.</p>
            )}
          </>
        )}
      </div>
    </StudioV2Dialog>
  );
}
