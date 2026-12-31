-- Snapshot the existing published title and icon only for details-enabled delivery.
-- The sender clears this snapshot when it freezes the first attempt or suppresses it.
ALTER TABLE homework_email_outbox ADD COLUMN homework_display jsonb;
ALTER TABLE learner_notices ADD COLUMN homework_display jsonb;
