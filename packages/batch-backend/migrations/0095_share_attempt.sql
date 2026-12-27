-- ESL-126. Stop every old Share writer before cutover. Fail fast instead of
-- queueing behind a forgotten writer; the whole migration then rolls back.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- share_token is the private homework URL secret. It is stored before the first
-- external write and survives retries, so one Share can only ever have one URL.
ALTER TABLE jobs
  ADD COLUMN share_attempt_id uuid,
  ADD COLUMN share_lease_until timestamptz,
  ADD COLUMN share_phase text CHECK (share_phase IN ('claimed', 'executing', 'authorized', 'cancelled', 'review_required')),
  ADD COLUMN share_token text,
  ADD CONSTRAINT jobs_share_attempt CHECK (
    (share_phase IS NULL AND share_attempt_id IS NULL AND share_lease_until IS NULL)
    OR (share_phase IS NOT NULL AND source_job_id IS NULL AND assignment_artifact IS NOT NULL
        AND publish_target IS NOT DISTINCT FROM 'html'
        AND (share_phase = 'review_required' OR share_attempt_id IS NOT NULL))
  ),
  ADD CONSTRAINT jobs_share_token CHECK (
    share_token IS NULL
    OR (share_token ~ '^[A-Za-z0-9_-]{21}[AQgw]$' AND source_job_id IS NULL
        AND publish_target IS NOT DISTINCT FROM 'html')
  );

-- Old Share jobs have no publication record: any unpublished one may already have
-- written a page under an unknown URL, including queued jobs reset by the previous
-- recovery. None is proof of a safe retry, so all of them need explicit review.
-- Drain queued and running work before upgrading to keep this set small.
UPDATE jobs j
SET state = 'failed',
    share_phase = 'review_required',
    error = CASE
      WHEN j.error ILIKE 'cancelled%' THEN j.error
      ELSE 'review_required: Share predates publication checkpoints'
        || COALESCE('; previous error: ' || j.error, '')
    END,
    finished_at = COALESCE(j.finished_at, CASE WHEN j.state = 'failed' THEN j.updated_at ELSE NOW() END),
    updated_at = NOW()
WHERE j.state IN ('queued', 'running', 'failed')
  AND j.source_job_id IS NULL
  AND j.assignment_artifact IS NOT NULL
  AND j.publish_target = 'html'
  AND j.html_url IS NULL
  AND j.publication_sequence = 0
  AND j.published_content_hash IS NULL
  AND EXISTS (SELECT 1 FROM assignment_sessions s WHERE s.share_job_id = j.id);
