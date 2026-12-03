-- Repeated cancellations incorrectly flagged occurrences already retired by series replacement.
UPDATE calendar_lesson_bindings b
SET attention_code = NULL, attention_details = NULL, reviewed_attention = NULL
FROM student_lessons l
WHERE l.id = b.lesson_id
  AND b.attention_code = 'protected_lesson_deleted'
  AND b.canceled_by_calendar AND b.provider_status = 'cancelled'
  AND l.status = 'scheduled' AND l.schedule_hidden_at IS NOT NULL
  AND l.schedule_hidden_reason = 'calendar_projection_replaced'
  AND NOT l.consumes_credit AND l.credit_event_id IS NULL AND l.completed_by IS NULL
  AND NOT EXISTS (SELECT 1 FROM student_credit_events c WHERE c.source_lesson_id = l.id);
