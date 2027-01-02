import {
  type FindStudentResultDto,
  studentMatchRank,
  studentSearchKey,
} from '@esl-pipeline/contracts';

import { getStudentProfiles } from './get-student-profiles.js';

const MAX_CANDIDATES = 5;

/** Search only active learners in the credential-bound workspace. */
export async function findStudent(args: {
  workspaceId: string;
  name: string;
}): Promise<FindStudentResultDto> {
  const name = args.name.trim();
  if (!name || name.length > 100) return { status: 'none', candidates: [], hasMore: false };
  const { students } = await getStudentProfiles({ workspaceId: args.workspaceId });
  const key = studentSearchKey(name);
  const rows = students
    .map((student) => ({ ...student, rank: studentMatchRank(student, key) }))
    .filter((row) => Number.isFinite(row.rank))
    .sort((left, right) => left.rank - right.rank);
  const candidates = rows.slice(0, MAX_CANDIDATES).map((row) => ({
    studentId: row.id,
    name: row.name,
  }));
  return {
    status: candidates.length === 0 ? 'none' : candidates.length === 1 ? 'single' : 'ambiguous',
    candidates,
    hasMore: rows.length > MAX_CANDIDATES,
  };
}
