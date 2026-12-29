import { randomBytes, randomUUID } from 'node:crypto';

import { withPgClient } from '../../src/infrastructure/db.js';
import { FilesystemTranscriptionStorage } from '../../src/infrastructure/transcription-storage.js';

// ASCII-only one-page handout for the disposable preview and HTTP upload tests.
export function samplePdf(text: string) {
  const stream = 'BT /F1 14 Tf 45 720 Td (' + text + ') Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n',
    xref = 'xref\n0 6\n0000000000 65535 f \n';
  objects.forEach((v, i) => {
    xref += String(pdf.length).padStart(10, '0') + ' 00000 n \n';
    pdf += i + 1 + ' 0 obj\n' + v + '\nendobj\n';
  });
  return pdf + xref + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + pdf.length + '\n%%EOF\n';
}

export async function seedPortalPair(directory: string) {
  const workspace = randomUUID(),
    user = randomUUID();
  const storage = new FilesystemTranscriptionStorage(directory);
  return withPgClient(async (db) => {
    await db.query("INSERT INTO workspaces (id,name) VALUES ($1,'Portal fixture')", [workspace]);
    await db.query("INSERT INTO users (id,email,password_hash) VALUES ($1,$2,'disabled')", [
      user,
      user + '@example.test',
    ]);
    async function learner(archived: boolean) {
      const student = randomUUID(),
        lesson = randomUUID(),
        upcoming = randomUUID(),
        hidden = randomUUID();
      const email = student + '@example.test';
      const identity = { subject: 'fixture-' + student, email, googleControlsMailbox: true };
      const credits = archived ? 2 : 7,
        amount = archived ? 6800 : 21000;
      const text = archived
        ? '[Student 00:05] I visited Lisbon last summer.'
        : '[Student 00:05] Could we move the meeting to Friday?';
      await db.query(
        'INSERT INTO students (id,workspace_id,student,archived_at) VALUES ($1,$2,$3,CASE WHEN $4 THEN now() END)',
        [student, workspace, archived ? 'Boris' : 'Anna', archived],
      );
      await db.query(
        'INSERT INTO student_portal_enrollments (student_id,workspace_id,email) VALUES ($1,$2,$3)',
        [student, workspace, email],
      );
      await db.query(
        `INSERT INTO student_lessons (id,student_id,workspace_id,starts_at,status,title,notes,schedule_hidden_at,duration_minutes) VALUES
        ($3,$1,$2,now()-interval '3 days','completed','PRIVATE CALENDAR','PRIVATE NOTE',NULL,60),
        ($4,$1,$2,now()+interval '2 days','scheduled',NULL,NULL,NULL,$6),
        ($5,$1,$2,now()-interval '1 day','scheduled',NULL,NULL,now(),60),
        (gen_random_uuid(),$1,$2,now()-interval '10 days','canceled',NULL,NULL,NULL,60)`,
        [student, workspace, lesson, upcoming, hidden, archived ? 45 : 60],
      );
      const payment = randomUUID();
      await db.query(
        `INSERT INTO student_payment_records(id,student_id,workspace_id,amount_minor,currency,note,voided_at,received_at)
        VALUES ($3,$1,$2,$4,'USD','PRIVATE RECEIPT',NULL,current_date-8),
        (gen_random_uuid(),$1,$2,99999,'USD',NULL,now(),current_date)`,
        [student, workspace, payment, amount],
      );
      await db.query(
        `INSERT INTO student_credit_events (id,student_id,workspace_id,event_type,quantity_delta,source_payment_id,voided_at) VALUES
        (gen_random_uuid(),$1,$2,'credit_added',$3,$4,NULL),
        (gen_random_uuid(),$1,$2,'credit_adjusted',100,NULL,now())`,
        [student, workspace, credits, payment],
      );
      const sheet = () =>
        'https://homework.eslpipeline.com/' + randomBytes(16).toString('base64url');
      const homework = sheet(),
        root = randomUUID();
      const contentHash = 'a'.repeat(64),
        draft = randomUUID(),
        prompt = randomUUID();
      const artifact = {
        format: 'assignment_v1',
        schemaVersion: 1,
        serializationVersion: 1,
        workingVersion: 1,
        contentHash,
        storageUri: 'local://drafts/content/' + contentHash + '.json',
      };
      for (const [id, state, target, url, sequence, parent] of [
        [root, 'succeeded', 'html', sheet(), 1, null],
        [randomUUID(), 'succeeded', 'html', homework, 2, root],
        [randomUUID(), 'awaiting_approval', 'html', sheet(), 3, root],
        [randomUUID(), 'succeeded', 'html', 'https://example.test/PRIVATE', 4, null],
        [randomUUID(), 'succeeded', 'notion', sheet(), 5, null],
        [randomUUID(), 'succeeded', 'html', sheet(), 6, null],
      ] as const) {
        await db.query(
          `INSERT INTO jobs (id,user_id,student_id,lesson_id,state,publish_target,html_url,publication_sequence,source_job_id,finished_at,md,assignment_artifact,assignment_renderer_version,draft_id,prompt_package_id,published_content_hash)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now()-$8::bigint * interval '1 minute','PRIVATE DRAFT',$10,3,$11,$12,$13)`,
          [
            id,
            user,
            student,
            lesson,
            state,
            target,
            url,
            sequence,
            parent,
            artifact,
            draft,
            prompt,
            sequence === 6 ? null : contentHash,
          ],
        );
      }
      const recordingId = randomUUID(),
        transcriptId = randomUUID(),
        session = randomUUID(),
        fingerprint = randomBytes(32).toString('hex');
      const pinned = await storage.putTranscript({ transcriptId, text });
      const working = await storage.putTranscript({
        transcriptId,
        text: 'PRIVATE WORKING TRANSCRIPT',
      });
      await db.query(
        "INSERT INTO recordings (id, source, workspace_id, student_id, bytes, status, audio_lifecycle, source_identity_kind, source_fingerprint_scheme, source_fingerprint) VALUES ($1, 'upload', $2, $3, 100, 'ingested', 'deleted', 'audio', 'prepared-media-sha256-v1', $4)",
        [recordingId, workspace, student, fingerprint],
      );
      await db.query(
        'INSERT INTO transcripts (id, recording_id, storage_uri, working_version, content_hash) VALUES ($1,$2,$3,2,$4)',
        [transcriptId, recordingId, working.uri, working.sha256],
      );
      const source = {
        lessonId: lesson,
        transcriptId,
        recordingId,
        transcriptWorkingVersion: 1,
        transcriptHash: pinned.sha256,
        transcriptStorageUri: pinned.uri,
        sourceIdentityKind: 'audio',
        sourceFingerprintScheme: 'prepared-media-sha256-v1',
        sourceFingerprint: fingerprint,
      };
      await db.query(
        "INSERT INTO assignment_sessions (id,user_id,student_id,lesson_id,recording_id,transcript_id,revision,confirmed_step,confirmed_snapshot) VALUES ($1,$2,$3,$4,$5,$6,2,'source',$7)",
        [
          session,
          user,
          student,
          lesson,
          recordingId,
          transcriptId,
          { student: { studentId: student }, source, context: null, create: null },
        ],
      );
      await db.query(
        "INSERT INTO assignment_source_bindings (id,workspace_id,user_id,student_id,assignment_session_id,source_identity_kind,source_fingerprint_scheme,source_fingerprint,binding_role,recording_id,transcript_id) VALUES (gen_random_uuid(),$1,$2,$3,$4,'audio','prepared-media-sha256-v1',$5,'confirmed',$6,$7)",
        [workspace, user, student, session, fingerprint, recordingId, transcriptId],
      );
      return {
        workspace,
        user,
        student,
        identity,
        lesson,
        upcoming,
        hidden,
        credits,
        amount,
        homework,
        text,
      };
    }
    return [await learner(false), await learner(true)] as const;
  });
}
