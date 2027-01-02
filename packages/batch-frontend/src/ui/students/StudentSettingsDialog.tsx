import { useState } from 'react';

import { type StudentSettings, studentSettingsSchema } from '@esl-pipeline/contracts';

import { getStudentProfile, type StudentProfile, saveStudentSettings } from '../../utils/api';
import { StudentDialog } from './StudentDialog';

export function StudentSettingsDialog({
  student,
  onClose,
  onSettingsChange,
}: {
  student: StudentProfile;
  onClose: () => void;
  onSettingsChange: (settings: StudentSettings) => void;
}) {
  const [expected, setExpected] = useState(() => ({
    displayName: student.displayName ?? student.student,
    aliases: student.aliases ?? [],
  }));
  const [stale, setStale] = useState(false);
  const [displayName, setDisplayName] = useState(expected.displayName);
  const [aliases, setAliases] = useState(student.aliases?.join('\n') ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = () => {
    if (!busy) onClose();
  };
  async function reload() {
    setBusy(true);
    try {
      const fresh = await getStudentProfile(student.id);
      const latest = {
        displayName: fresh.displayName ?? fresh.student,
        aliases: fresh.aliases ?? [],
      };
      onSettingsChange(latest);
      setExpected(latest);
      setDisplayName(latest.displayName);
      setAliases(latest.aliases.join('\n'));
      setStale(false);
      setError(null);
    } catch {
      setError('Could not reload settings. Your edits are still here.');
    } finally {
      setBusy(false);
    }
  }
  async function save() {
    if (busy || stale) return;
    const parsed = studentSettingsSchema.safeParse({
      displayName,
      aliases: aliases.split('\n').filter((line) => line.trim()),
    });
    if (!parsed.success) {
      setError(
        'Enter a display name and up to 10 distinct aliases. Use 1–100 characters per name.',
      );
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await saveStudentSettings(student.id, { ...parsed.data, expected });
      if (result === 'stale') {
        setStale(true);
        setError('Settings changed elsewhere. Copy any edits you want to keep before reloading.');
        setBusy(false);
        return;
      }
      onSettingsChange(parsed.data);
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not save student settings.');
      setBusy(false);
    }
  }
  return (
    <StudentDialog open titleId="student-settings-title" onCancel={cancel}>
      <form
        className="student-settings"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <h2 id="student-settings-title">Student settings</h2>
        <label>
          Display name
          <input
            required
            maxLength={100}
            value={displayName}
            disabled={busy}
            onChange={(event) => setDisplayName(event.target.value)}
          />
        </label>
        <p>
          Original name <strong>{student.student}</strong> stays searchable and is still used in
          invitations, messages and receipts.
        </p>
        <label>
          Search aliases (optional)
          <textarea
            rows={3}
            value={aliases}
            disabled={busy}
            onChange={(event) => setAliases(event.target.value)}
            aria-describedby="student-alias-help"
          />
        </label>
        <p id="student-alias-help">
          One per line, up to 10. Use names like Sasha or Саша to find this student in the
          directory, assignments and ChatGPT Tutor.
        </p>
        {error && <p role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" disabled={busy} onClick={cancel}>
            Cancel
          </button>
          {stale ? (
            <button
              className="workspace-primary-btn"
              type="button"
              disabled={busy}
              onClick={() => void reload()}
            >
              {busy ? 'Reloading…' : 'Discard edits and reload'}
            </button>
          ) : (
            <button className="workspace-primary-btn" type="submit" disabled={busy}>
              {busy ? 'Saving…' : 'Save changes'}
            </button>
          )}
        </div>
      </form>
    </StudentDialog>
  );
}
