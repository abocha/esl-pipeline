-- ESL-126. Quiesce old Share writers before cutover. NULL on a pre-cutover
-- running/failed job is unknown provenance, never proof of a safe retry.
ALTER TABLE jobs
  ADD COLUMN share_attempt_id uuid,
  ADD COLUMN share_lease_until timestamptz,
  ADD COLUMN share_phase text CHECK (share_phase IN ('claimed', 'executing', 'stopped_before_publish', 'authorized', 'cancelled', 'review_required')),
  ADD CONSTRAINT jobs_share_attempt CHECK (
    (share_phase IS NULL AND share_attempt_id IS NULL AND share_lease_until IS NULL)
    OR (share_phase IS NOT NULL AND source_job_id IS NULL AND assignment_artifact IS NOT NULL
        AND publish_target IS NOT DISTINCT FROM 'html'
        AND (share_phase = 'review_required' OR share_attempt_id IS NOT NULL))
  );

-- The previous recovery reset failed jobs to queued and erased both timestamps
-- and error. A retained delivery cannot distinguish such a reset from first use.
-- Drain ordinary queued work before upgrading to minimize manual review.
UPDATE jobs j
SET state = 'failed',
    share_phase = 'review_required',
    error = 'review_required: queued before Share checkpoints',
    finished_at = NOW(),
    updated_at = NOW()
WHERE j.state = 'queued'
  AND j.source_job_id IS NULL
  AND j.assignment_artifact IS NOT NULL
  AND j.publish_target = 'html'
  AND j.html_url IS NULL
  AND j.publication_sequence = 0
  AND j.published_content_hash IS NULL
  AND j.error IS NULL
  AND EXISTS (SELECT 1 FROM assignment_sessions s WHERE s.share_job_id = j.id);
