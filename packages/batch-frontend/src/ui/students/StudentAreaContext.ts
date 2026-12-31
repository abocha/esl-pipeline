import { useOutletContext } from 'react-router-dom';

import type { StudentProfile } from '../../utils/api';

export interface StudentAreaContextValue {
  student: StudentProfile | null;
  studentId: string;
  studentLoading: boolean;
  studentError: string | null;
  // Counts reloads asked for through refreshStudent, so data read beside the student is read again.
  studentReload: number;
  refreshStudent: () => Promise<void>;
}

export function useStudentAreaContext(): StudentAreaContextValue {
  return useOutletContext<StudentAreaContextValue>();
}
