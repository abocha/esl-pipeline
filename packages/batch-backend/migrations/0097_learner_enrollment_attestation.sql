-- Existing grants have no recorded attestation and remain usable in the closed pilot.
ALTER TABLE student_portal_enrollments
  ADD COLUMN access_attested_at timestamptz,
  ADD COLUMN access_attested_by uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD CONSTRAINT portal_attestation_actor_requires_time
    CHECK (access_attested_by IS NULL OR access_attested_at IS NOT NULL);
