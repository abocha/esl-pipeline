-- Existing grants keep their existing scopes. Workspace income reporting requires new consent.
ALTER TABLE mcp_oauth_grants
  DROP CONSTRAINT mcp_oauth_grants_scope_check,
  ADD CONSTRAINT mcp_oauth_grants_scope_check
  CHECK (scope IN (
    'teaching_context.read',
    'teaching_context.read billing.read',
    'teaching_context.read lesson_transcript.read',
    'teaching_context.read billing.read lesson_transcript.read',
    'teaching_context.read income_report.read'
  ));
