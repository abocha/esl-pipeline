export interface PromptPackageRecord {
  id: string;
  recordingId: string;
  transcriptId: string;
  assignmentSessionId?: string | null;
  studentId?: string | null;
  lessonId?: string | null;
  studentMemorySnapshotId?: string | null;
  studentMemorySnapshotHash?: string | null;
  selectedLessonMemoryIds?: string[];
  selectedHomeworkMemoryIds?: string[];
  retrievalPolicyVersion?: string | null;
  profilePath?: string | null;
  resolvedProfileId?: string | null;
  resolvedProfileHash?: string | null;
  resolvedProfileRevisionId?: string | null;
  resolvedProfileUpdatedAt?: Date | null;
  resolvedProfileVersionLabel?: string | null;
  resolvedProfileStatus?: 'draft' | 'active' | 'deprecated' | null;
  resolvedTemplateId?: string | null;
  resolvedTemplateHash?: string | null;
  resolvedTemplateRevisionId?: string | null;
  resolvedTemplateUpdatedAt?: Date | null;
  resolvedTemplateVersionLabel?: string | null;
  resolvedTemplateStatus?: 'draft' | 'active' | 'deprecated' | null;
  templateVersion: string;
  notes?: string | null;
  /** The transcript text it was built from. Unknown for packages made before this was recorded. */
  transcriptWorkingVersion?: number | null;
  transcriptContentHash?: string | null;
  storageUri: string;
  requestEnvelope?: unknown | null;
  createdAt: Date;
  updatedAt: Date;
}
