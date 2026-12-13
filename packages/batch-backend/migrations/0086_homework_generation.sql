CREATE TABLE homework_generation_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  model text NOT NULL CHECK (model IN ('gpt-6.3-astra', 'gpt-6.1-sol'))
);

CREATE TABLE homework_generations (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  prompt_package_id uuid NOT NULL REFERENCES prompt_packages(id) ON DELETE CASCADE,
  requested_model text NOT NULL,
  actual_model text,
  tokens integer CHECK (tokens >= 0),
  response_id text,
  started_at timestamptz NOT NULL DEFAULT now(),
  heartbeat_at timestamptz NOT NULL DEFAULT now(),
  reclaim_after timestamptz NOT NULL,
  finished_at timestamptz,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'failed', 'succeeded', 'interrupted')),
  result jsonb
);

CREATE UNIQUE INDEX idx_homework_generation_running
  ON homework_generations(user_id, prompt_package_id) WHERE status = 'running';
CREATE INDEX idx_homework_generation_recent ON homework_generations(started_at DESC);
