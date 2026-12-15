Add future Kysely migrations to this directory as timestamp-prefixed TypeScript files.
The initial schema migration creates the organisation, user, settings, and audit-log
tables. Kysely manages its own `kysely_migration` and `kysely_migration_lock` tables,
so no separate migration-history table or bootstrap migration is needed.
