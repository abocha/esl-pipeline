-- Existing teaching grants remain valid and do not acquire billing privileges.
ALTER TABLE mcp_oauth_grants
  DROP CONSTRAINT mcp_oauth_grants_scope_check,
  ADD CONSTRAINT mcp_oauth_grants_scope_check
  CHECK (scope IN ('teaching_context.read', 'teaching_context.read billing.read'));
