# PostgreSQL Hardening + Offline Data-Preserving Migration Plan

## Meta

- Audience: maintainers and batch-backend agents.
- Authority Level: active infrastructure roadmap.
- Last Verified Against: 2026-05-17 repo state.
- Owner: founder-maintainer + backend maintainers.
- Review Cadence: after database hardening or migration PRs.
- Status: `roadmap`.
- Exit Trigger: retire after migration governance and Postgres operations are fully represented in runbooks, schema docs, and package READMEs.
- Current Focus: verify installations against migration governance and capture remaining operator decisions.

## Constraints and remaining evidence

Versioned migrations own schema changes. Runtime patching is retired. Use [database health](../../operations/postgres-ops-health.md), [backup and restore](../../operations/postgres-backup-restore.md) and the [offline deployment gates](../../backend-frontend/DEPLOYMENT.md). Preserve existing data, fence incompatible writers and compare the generated baseline with the migration chain. Never reset a real database to resolve drift.

Verify startup limits, connection capacity and query plans against representative workloads before changing indexes. RLS readiness is separate from enabling enforcement. Review tenant policy, connection identity, migration access and rollback before any switch. Current application checks remain required.
