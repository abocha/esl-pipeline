import { listStudentSearchOptions } from './student-profiles-store.js';

/** Only teacher pickers and Tutor lookup. Never truncate before resolving ambiguity. */
export async function getStudentProfiles({ workspaceId }: { workspaceId: string }) {
  const students = await listStudentSearchOptions(workspaceId);
  return { students };
}
