import { createContext, useContext, useLayoutEffect, useRef } from 'react';
export interface StudentEdits {
  dirty: boolean;
  busy?: boolean;
  /** Asked before leaving; Learning edits are described when it is absent. */
  question?: string;
  save?: () => Promise<boolean>;
  discard: () => void;
}
export const StudentWorkspaceContext = createContext({
  version: 0,
  refresh: () => {},
  confirmLeave: async () => true,
  /** Each owner keeps its own entry, so a page rendering under an open form cannot replace it. */
  registerEdits: (_owner: object, _edits: StudentEdits | null) => {},
});
export const useStudentDirectoryRefresh = () => useContext(StudentWorkspaceContext);
export function useStudentPageEdits(edits: StudentEdits) {
  const { registerEdits } = useContext(StudentWorkspaceContext);
  const owner = useRef({}).current;
  // Refresh registration before the shared router blocker reads it in its passive effect.
  useLayoutEffect(() => {
    registerEdits(owner, edits);
    return () => registerEdits(owner, null);
  }, [registerEdits, owner, edits]);
}
