import { isAxiosError } from 'axios';
import { ChevronRight } from 'lucide-react';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';

import {
  createStudentProfile,
  getProfileContent,
  listStudents,
  restoreStudentProfile,
  type StudentProfile,
} from '../../utils/api';
import { StudioV2Dialog } from '../studio-v2/StudioV2Dialog';
import { DiscardChangesPrompt } from '../system/DiscardChangesPrompt';
import { ProductButton } from '../system/ProductButton';
import {
  buildCreateStudentPayload,
  buildProfileDraftDiff,
  type CreateStudentFormState,
  type FoundationalProfileFormState,
  foundationalProfileFormToStructuredContent,
  foundationalProfileToFormState,
  INITIAL_CREATE_STUDENT_FORM,
  PROFILE_FORM_FIELD_LABELS,
} from './StudentProfileUi.logic';
import { useStudentPageEdits } from './StudentWorkspaceContext';
import './CreateStudentDialog.css';

export type NewStudentDestination = 'learning' | 'billing';

type ProfileField = keyof FoundationalProfileFormState;

/** The rest of the learner profile, in the order the profile editor uses. */
const MORE_FIELDS: readonly { key: ProfileField; placeholder: string }[] = [
  { key: 'communicationContexts', placeholder: 'Client calls\nTeam updates' },
  { key: 'interestsAndUsefulThemes', placeholder: 'Photography\nTravel' },
  { key: 'stableStrengths', placeholder: 'High motivation\nFast comprehension' },
  { key: 'persistentChallenges', placeholder: 'Articles\nSpoken transitions' },
  { key: 'studyPreferences', placeholder: 'Short practice\nLikes explicit correction' },
  { key: 'durableConstraints', placeholder: 'Limited evening time\nMostly on a phone' },
  { key: 'teacherNotes', placeholder: 'Anything else to keep in mind' },
];

/** The server treats names that differ only in case or spacing as one student. */
const sameName = (left: string, right: string) => nameKey(left) === nameKey(right);
const nameKey = (name: string) => name.trim().replaceAll(/\s+/g, ' ').toLowerCase();

async function findByName(name: string): Promise<StudentProfile | undefined> {
  const { items } = await listStudents({
    q: name.replaceAll(/\s+/g, ' '),
    status: 'all',
    limit: 200,
  });
  return items.find((item) => sameName(item.student, name));
}

/** Whether the stored profile is the one typed here, so a lost answer can be settled. */
async function hasTypedProfile(studentId: string, form: CreateStudentFormState): Promise<boolean> {
  const stored = await getProfileContent(studentId).catch(() => null);
  if (!stored?.structuredContent) return false;
  // Both sides lose list marks and blank lines, whichever of them the server kept.
  const plain = (fields: FoundationalProfileFormState) =>
    foundationalProfileToFormState(foundationalProfileFormToStructuredContent(fields));
  const base = plain(foundationalProfileToFormState(stored.structuredContent));
  return buildProfileDraftDiff({ base, draft: plain(form) }).length === 0;
}

export function CreateStudentDialog({
  onClose,
  onReady,
}: {
  /** `recheck` means a student may have been added without an answer. */
  onClose: (recheck: boolean) => void;
  /** The student exists and can be opened: just added, found under the same name, or restored. */
  onReady: (student: StudentProfile, destination: NewStudentDestination, added: boolean) => void;
}) {
  const [form, setForm] = useState(INITIAL_CREATE_STUDENT_FORM);
  const [busy, setBusy] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [existing, setExisting] = useState<StudentProfile | null>(null);
  const [discarding, setDiscarding] = useState<'close' | 'existing' | null>(null);
  const unconfirmed = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  const nameErrorId = useId();
  // Every field begins empty, so any text is the tutor's own.
  const dirty = Object.values(form).some((value) => value !== '');
  const hasNotes = Object.entries(form).some(([key, value]) => key !== 'student' && value.trim());

  useEffect(() => {
    mounted.current = true;
    // After the dialog has opened, or it would focus its own close button.
    nameInput.current?.focus();
    return () => {
      mounted.current = false;
    };
  }, []);

  // Fields are disabled while a request runs, which drops the keyboard's place in the form.
  useEffect(() => {
    if (busy) return;
    if (nameError) nameInput.current?.focus();
    else if (error) submitButton.current?.focus();
  }, [busy, nameError, error]);

  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  // The browser's Back button leaves the page under this form.
  useStudentPageEdits({
    dirty,
    busy: busy !== null,
    question:
      'The new student has not been added yet. Cancel to go back and finish, or discard what you typed.',
    discard: () => onClose(unconfirmed.current),
  });

  const change = (key: keyof CreateStudentFormState, value: string) => {
    setForm((current) => ({ ...current, [key]: value }));
    setError(null);
    if (key === 'student') {
      setNameError(null);
      setExisting(null);
    }
  };

  const requestClose = () => {
    if (busy) return;
    if (dirty) setDiscarding('close');
    else onClose(unconfirmed.current);
  };

  const showExisting = (student: StudentProfile | undefined) => {
    setExisting(student ?? null);
    setNameError(
      !student
        ? 'This name is already in use. Use another name.'
        : student.archivedAt
          ? `“${student.student}” is in Archived. Restore them, or use another name.`
          : unconfirmed.current
            ? `“${student.student}” is in your students now, perhaps from your last try. Open them to check.`
            : `You already have “${student.student}”. For a new student, use another name.`,
    );
  };

  const add = async (destination: NewStudentDestination) => {
    if (busy || discarding) return;
    const { payload, validationError } = buildCreateStudentPayload(form);
    setError(null);
    if (!payload) {
      setNameError(validationError ?? 'Enter a name.');
      return;
    }
    setBusy('Adding…');
    try {
      const student = await createStudentProfile(payload);
      if (mounted.current) onReady(student, destination, true);
      return;
    } catch (failure) {
      const { cause, message } = failure as Error;
      const status = isAxiosError(cause) ? cause.response?.status : undefined;
      const taken = status === 409;
      if (!taken && status !== undefined && status < 500) {
        if (mounted.current) setError(message);
        return;
      }
      // No answer, or a refusal after an attempt without one: the student may be stored already.
      if (!taken) unconfirmed.current = true;
      const found = await findByName(payload.student).catch(() => undefined);
      const ours = found && !found.archivedAt && unconfirmed.current;
      if (ours && (!hasNotes || (await hasTypedProfile(found.id, form)))) {
        if (mounted.current) onReady(found, destination, true);
        return;
      }
      if (!mounted.current) return;
      if (taken || found) showExisting(found);
      else
        setError(
          `We couldn’t confirm that “${payload.student}” was added. Try again: it won’t make a second copy.`,
        );
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const openExisting = async () => {
    if (!existing) return;
    if (!existing.archivedAt) {
      onReady(existing, 'learning', false);
      return;
    }
    setBusy('Restoring…');
    try {
      const restored = await restoreStudentProfile(existing.id);
      if (mounted.current) onReady(restored, 'learning', false);
    } catch (failure) {
      if (mounted.current)
        setError(failure instanceof Error ? failure.message : 'Unable to restore student.');
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const note = (key: ProfileField, placeholder: string, rows = 2) => (
    <label key={key}>
      {PROFILE_FORM_FIELD_LABELS[key]}
      <textarea
        rows={rows}
        value={form[key]}
        placeholder={placeholder}
        onChange={(event) => change(key, event.target.value)}
      />
    </label>
  );

  return (
    <StudioV2Dialog title="Add student" drawer closeDisabled={busy !== null} onClose={requestClose}>
      <form
        className="add-student"
        noValidate
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void add('learning');
        }}
      >
        <fieldset className="add-student__fields" disabled={busy !== null}>
          <div className="add-student__identity">
            <label>
              Name
              <input
                ref={nameInput}
                autoComplete="off"
                required
                aria-invalid={nameError ? true : undefined}
                aria-describedby={nameError ? nameErrorId : undefined}
                value={form.student}
                onChange={(event) => change('student', event.target.value)}
              />
            </label>
            <label>
              {PROFILE_FORM_FIELD_LABELS.overallLevel}
              <input
                autoComplete="off"
                value={form.overallLevel}
                placeholder="A2, B1, mixed"
                onChange={(event) => change('overallLevel', event.target.value)}
              />
            </label>
          </div>
          {nameError ? (
            <div className="add-student__name-error">
              <p id={nameErrorId} role="alert">
                {nameError}
              </p>
              {existing ? (
                <ProductButton
                  type="button"
                  variant="secondary"
                  onClick={() => (hasNotes ? setDiscarding('existing') : void openExisting())}
                >
                  {existing.archivedAt ? 'Restore' : 'Open'} {existing.student}
                </ProductButton>
              ) : null}
            </div>
          ) : null}
          {note('primaryGoals', 'Job interviews\nTravel')}
          <details className="add-student__more">
            <summary>
              <ChevronRight size={16} aria-hidden="true" />
              More for the learner profile
            </summary>
            <div className="add-student__notes">
              {MORE_FIELDS.map((field) => note(field.key, field.placeholder))}
            </div>
          </details>
          <p className="add-student__hint">
            Only the name is required. You can fill in the rest later in Learning.
          </p>
        </fieldset>
        <footer className="add-student__footer">
          {error ? (
            <p className="add-student__error" role="alert">
              {error}
            </p>
          ) : null}
          {discarding ? (
            <DiscardChangesPrompt
              label="Unsaved new student"
              onKeepEditing={() => setDiscarding(null)}
              onDiscard={() => {
                if (discarding === 'close') onClose(unconfirmed.current);
                else {
                  setDiscarding(null);
                  void openExisting();
                }
              }}
            />
          ) : (
            <div className="add-student__actions">
              <ProductButton
                type="button"
                variant="quiet"
                disabled={busy !== null}
                onClick={requestClose}
              >
                Cancel
              </ProductButton>
              <ProductButton
                type="button"
                variant="secondary"
                disabled={busy !== null}
                onClick={() => void add('billing')}
              >
                Add and open billing
              </ProductButton>
              <ProductButton
                ref={submitButton}
                type="submit"
                className="add-student__submit"
                busy={busy !== null}
              >
                {busy ?? 'Add student'}
              </ProductButton>
            </div>
          )}
        </footer>
      </form>
    </StudioV2Dialog>
  );
}
