import { AudioLines, FileText } from 'lucide-react';

export type LessonSourceMode = 'audio' | 'transcript';

const choices = [
  {
    mode: 'audio',
    Icon: AudioLines,
    title: 'Upload lesson recording',
    detail: 'Audio or video recording',
  },
  {
    mode: 'transcript',
    Icon: FileText,
    title: 'Use an existing transcript',
    detail: 'Paste text you already have',
  },
] as const;

/** The same choice starts an assignment from a lesson and changes the source later. */
export function LessonSourceChoice({
  mode,
  busy = false,
  onChoose,
}: {
  mode: LessonSourceMode | null;
  busy?: boolean;
  onChoose: (mode: LessonSourceMode) => void;
}) {
  return (
    <fieldset className="assignment-source-choice" aria-busy={busy || undefined}>
      <legend>Choose the lesson source</legend>
      <div className="assignment-source-choice__options">
        {choices.map(({ mode: option, Icon, title, detail }) => (
          <button
            key={option}
            type="button"
            className={mode === option ? 'is-selected' : ''}
            aria-pressed={mode === option}
            // Stays focusable, so the keyboard keeps its place while the assignment is created.
            aria-disabled={busy || undefined}
            onClick={() => {
              if (!busy) onChoose(option);
            }}
          >
            <Icon aria-hidden="true" />
            <span className="assignment-source-choice__copy">
              <strong>{title}</strong>
              <small>{detail}</small>
            </span>
          </button>
        ))}
      </div>
    </fieldset>
  );
}
