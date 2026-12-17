-- Existing workspaces keep lesson-calendar-only scheduling. Extra calendars belong to a selected connection.
ALTER TABLE portal_booking_rules
  ADD COLUMN conflict_calendar_ids text[] NOT NULL DEFAULT '{}',
  ADD COLUMN conflict_connection_id uuid REFERENCES workspace_calendar_connections(id),
  ADD CONSTRAINT portal_booking_conflict_sources CHECK (
    cardinality(conflict_calendar_ids) <= 8
    AND (cardinality(conflict_calendar_ids) = 0) = (conflict_connection_id IS NULL)
  );
ALTER TABLE portal_booking_requests ADD COLUMN policy_version uuid;
-- A claimed attempt is single-use, but remains invalidatable while Telegram is in flight.
ALTER TABLE student_portal_telegram_attempts ADD COLUMN claimed_at timestamptz;
ALTER TABLE homework_email_outbox DROP CONSTRAINT homework_email_outbox_status_check,
  ADD CONSTRAINT homework_email_outbox_status_check CHECK (
    status IN ('pending','accepted','suppressed','expired','failed','unknown')
  );
