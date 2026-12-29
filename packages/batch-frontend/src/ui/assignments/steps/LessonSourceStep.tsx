import { FileText, RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { ProductButton } from '../../system/ProductButton';
import type { LessonSourceStepProps } from '../assignment-step-props';
import { LessonSourceChoice, type LessonSourceMode } from './LessonSourceChoice';

export function LessonSourceStep({
  children,
  studentSelected,
  manualSaving,
  manualError,
  sourcePrepared = false,
  uploading = false,
  manualSource = false,
  lessonSummary,
  preparedSourceKey,
  start,
  onCreateManualTranscript,
}: LessonSourceStepProps) {
  const [mode, setMode] = useState<LessonSourceMode>('audio');
  const [text, setText] = useState('');
  const [changingSource, setChangingSource] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (start) setMode(start.mode);
  }, [start]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: focus follows a start, not a later toggle.
  useEffect(() => {
    if (!start || start.mode !== mode) return;
    root.current
      ?.querySelector<HTMLElement>(
        mode === 'transcript' ? 'textarea' : '.assignment-source-choice [aria-pressed="true"]',
      )
      ?.focus({ preventScroll: true });
  }, [start, mode === start?.mode]);
  useEffect(() => {
    if (sourcePrepared && preparedSourceKey !== undefined) setChangingSource(false);
  }, [preparedSourceKey, sourcePrepared]);
  const showChooser = !uploading && (!sourcePrepared || changingSource);

  return (
    <div ref={root} className="assignment-step assignment-step--source">
      <header className="lesson-source-header">
        <div>
          <h2>
            {showChooser
              ? 'Add lesson source'
              : manualSource
                ? 'Lesson transcript'
                : 'Lesson recording'}
          </h2>
          {lessonSummary ? <p>{lessonSummary}</p> : null}
        </div>
        {sourcePrepared && !uploading ? (
          <button
            type="button"
            className="lesson-source-action"
            onClick={() => setChangingSource(!changingSource)}
          >
            {changingSource ? 'Keep current source' : 'Change source'}
          </button>
        ) : null}
      </header>
      {showChooser ? <LessonSourceChoice mode={mode} onChoose={setMode} /> : null}

      {showChooser && mode === 'audio' ? (
        <div className="assignment-source-pane">{children}</div>
      ) : showChooser ? (
        <div className="assignment-source-pane assignment-source-pane--manual">
          <label htmlFor="manual-lesson-transcript">Existing lesson transcript</label>
          <textarea
            id="manual-lesson-transcript"
            rows={14}
            value={text}
            placeholder="Paste the lesson transcript here…"
            onChange={(event) => setText(event.target.value)}
          />
          <p className="assignment-source-pane__hint">
            This becomes the durable lesson source. No audio transcription is started.
          </p>
          {manualError ? <p className="assignment-source-pane__error">{manualError}</p> : null}
          <ProductButton
            busy={manualSaving}
            disabled={!studentSelected || !text.trim()}
            icon={manualError ? <RotateCcw /> : <FileText />}
            onClick={() => void onCreateManualTranscript(text, 'Pasted lesson transcript')}
          >
            {manualError ? 'Retry transcript' : 'Use transcript'}
          </ProductButton>
          {!studentSelected ? (
            <p className="assignment-source-pane__error">Select a student first.</p>
          ) : null}
        </div>
      ) : null}
      {!showChooser ? children : null}
    </div>
  );
}
