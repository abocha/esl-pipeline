import type React from 'react';

import type { StudentOption } from '../../utils/api';
import type { LessonSourceMode } from './steps/LessonSourceChoice';

export interface FocusedStepProps {
  children?: React.ReactNode;
}

export interface StudentStepProps extends FocusedStepProps {
  students: StudentOption[];
  selectedStudentId: string;
  selectionLocked?: boolean;
  loading?: boolean;
  error: string | null;
  onSelect: (studentId: string) => void;
  onContinue: () => void;
}

export interface LessonSourceStepProps extends FocusedStepProps {
  studentSelected: boolean;
  manualSaving: boolean;
  manualError: string | null;
  transcriptReady: boolean;
  lessonSummary?: string | null;
  manualSource?: boolean;
  uploading?: boolean;
  sourcePrepared?: boolean;
  preparedSourceKey?: string;
  /** A new object for each assignment started by choosing its source. */
  start?: { mode: LessonSourceMode } | null;
  onCreateManualTranscript: (text: string, displayName?: string) => Promise<void>;
}
