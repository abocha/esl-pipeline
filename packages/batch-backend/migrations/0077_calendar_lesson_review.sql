ALTER TABLE calendar_operations DROP CONSTRAINT calendar_operations_kind_check;
ALTER TABLE calendar_operations ADD CONSTRAINT calendar_operations_kind_check
  CHECK (kind IN ('setup','create','bind','sync','refresh','cancel_lesson'));

ALTER TABLE calendar_lesson_bindings
  ADD COLUMN attention_details jsonb,
  ADD COLUMN reviewed_attention text;

-- These codes were mirrored from a lesson to its series by the previous writer.
UPDATE calendar_schedule_bindings SET attention_code=NULL
WHERE attention_code IN ('protected_lesson_changed','protected_lesson_deleted');

UPDATE calendar_lesson_bindings lb SET attention_code='provider_event_missing'
FROM calendar_schedule_bindings b
WHERE b.id=lb.schedule_binding_id AND b.kind='one_off'
  AND b.attention_code='provider_event_missing' AND lb.attention_code IS NULL
  AND lb.provider_status<>'cancelled';

UPDATE calendar_schedule_bindings b SET attention_code=NULL
WHERE b.kind='one_off' AND b.attention_code='provider_event_missing'
  AND EXISTS (SELECT 1 FROM calendar_lesson_bindings lb WHERE lb.schedule_binding_id=b.id);
