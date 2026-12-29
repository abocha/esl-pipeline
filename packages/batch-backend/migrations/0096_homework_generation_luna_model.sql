-- Allow admins to select gpt-5.6-luna for homework/assignment generation
-- without modifying the existing persisted setting or historical runs.
ALTER TABLE homework_generation_settings
  DROP CONSTRAINT homework_generation_settings_model_check,
  ADD CONSTRAINT homework_generation_settings_model_check
  CHECK (model IN ('gpt-6.3-astra', 'gpt-6.1-sol', 'gpt-5.6-luna'));
