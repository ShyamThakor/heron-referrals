# Operations

## Environment configuration

Copy [`.env.example`](../.env.example) on the first local setup and replace its placeholders. The supplied Compose configuration reads the root `.env` for interpolation. Running Node directly requires these values in the process environment. The backend does not read the root `.env` itself.

| Variables | Local setup and deployment notes |
| --- | --- |
| `HTTP_PORT`, `MAILPIT_HTTP_PORT`, `MAILPIT_SMTP_PORT` | Published host ports. Defaults are 8080, 8025 and 1025. Changing the host SMTP port does not change the worker's connection to `mailpit:1025` inside Compose. |
| `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_DATABASE` | Compose uses `mysql:3306`. Use the same database for the APIs, worker, migration runner and seed commands. MySQL timestamps use UTC at the application connection. |
| `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_ROOT_PASSWORD` | Set an application account password and a separate MySQL root password. App processes and maintenance commands use the application account. The MySQL image applies account initialization variables when its data directory is empty. |
| `REDIS_HOST`, `REDIS_PORT` | Defaults to `redis:6379` in Compose. The deployment shares Redis for BullMQ, sessions, partner limits, and live updates. Keep it on a trusted private network. |
| `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD` | Local MinIO account. Use a strong password of at least eight characters. |
| `STORAGE_PROVIDER`, `AWS_REGION`, `S3_BUCKET` | Local Compose sets `minio`. Set `s3` in the production workload environment. The backend requires a region and bucket, with `S3_REGION` accepted as a legacy region name. The APIs and worker check the bucket at startup. |
| `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | MinIO uses the configured HTTP(S) origin, normally `http://minio:9000`, with path-style requests enabled by default. AWS S3 mode uses the regional AWS endpoint. |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Match the MinIO account for local Compose. AWS S3 mode uses the SDK credential chain. See [production object storage](../README.md#production-object-storage). |
| `JWT_SECRET`, `JWT_ISSUER`, `AUTH_SESSION_TTL_SECONDS` | Use a unique signing secret of at least 32 characters, shared across replicas. Issuer defaults to `heron-referrals` and session TTL defaults to 86,400 seconds. |
| `WEBHOOK_ENCRYPTION_KEY` | Optional separate key of at least 32 characters. Configure the same value on APIs and workers. If unset, Heron derives encryption material from `JWT_SECRET`. Preserve the encryption material when deploying replacements so existing webhook signing secrets can still be decrypted. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM` | Worker settings. Defaults are `mailpit`, `1025` and `notifications@heron.example`. Set them to match the production relay. |
| `SMTP_SECURE`, `SMTP_REQUIRE_TLS`, `SMTP_USER`, `SMTP_PASSWORD` | Worker TLS and optional relay credentials. Set both credentials when authenticating. Authenticated SMTP requires TLS. Use `SMTP_SECURE=true` for implicit TLS or `SMTP_REQUIRE_TLS=true` for a required STARTTLS upgrade. |
| `APP_MODE`, `PORT` | Compose sets `APP_MODE=api` for both API replicas and `APP_MODE=worker` for the worker. The API listens on container port 3000. The worker consumes jobs and has no HTTP listener. |

Keep environment files and issued partner keys private. The repository's [`.gitignore`](../.gitignore) excludes `.env` and local build artifacts. The [template](../.env.example) contains only local defaults and placeholders.

## Database migration and rollout

A clean setup starts MySQL, Redis, and MinIO before running migrations from the updated API image. The [quick start](../README.md#quick-start) has the full sequence. Use `db:migrate:status` to inspect recorded and pending migrations. API and worker startup require the expected entries in the Kysely migration ledger. Schema changes run through the one-off migration runner.

For a populated deployment:

1. Pause writes and automated retries. Stop API writers and workers, including any replicas outside this Compose project. Wait for in-flight work to finish. Keep MySQL, Redis, and object storage running.
2. Back up the database and verify the connection points to the intended environment. Preserve Redis and object storage data.
3. Build the matching release artifacts, record migration status, apply the pending migrations, and check status again.

   ```sh
   docker compose build
   docker compose run --rm api1 npm run db:migrate:status
   docker compose run --rm api1 npm run db:migrate
   docker compose run --rm api1 npm run db:migrate:status
   ```

4. Start the updated APIs and workers together with `docker compose up -d --wait`. Check readiness, worker logs, and a controlled upload before reopening writes.

MySQL commits DDL independently of the migration ledger. If a pending migration reports that its objects already exist, leave writers stopped and compare `db:migrate:status` and the `kysely_migration` rows against the corresponding [migration source](../backend/src/db/migrations/). Use `SHOW CREATE TABLE` and `SHOW INDEX` on the affected tables. The patient-identity and extraction-lease migrations contain separate index statements, so verify those indexes as well as the columns or table. Compare the full definition of any pending check-constraint change with the migration. The referral deadline data backfill is separate from its schema migration.

Only reconcile a missing ledger entry after an operator has verified that all corresponding statements are reflected in the schema or data, under a backup and exclusive maintenance window. Reapply migration status checks before restarting traffic. Preserve populated objects and prefer a reviewed forward repair.

## Worker jobs and storage

| BullMQ queue | Work and recovery |
| --- | --- |
| `heron-referrals` | Extracts text from stored PDFs and writes suggestions. Temporary failures retry. A database lease fences stale workers, and a recovery sweep rediscovers pending or expired attempts. |
| `heron-notification-delivery` | Delivers email, signed webhooks, and live referral invalidations. Durable delivery records commit with their related database writes. The worker reserves due rows and can redispatch interrupted handoffs. |
| `heron-csv-exports` | Streams filtered referral data to a temporary file, then uploads the finished CSV to private object storage. The worker recovers pending jobs and purges expired artifacts. |

Keep at least one worker running for extraction, overdue alerts, notifications, live event dispatch, and CSV creation. Both API replicas and all workers need the same MySQL, Redis, and storage settings. The worker health check confirms the process is alive. A worker startup log and successful processing of a test job provide stronger operational checks. The extraction recovery sweep runs every 30 seconds. The CSV scheduler checks every two seconds and starts an expiry sweep about once a minute.

PDFs and CSVs are kept in the private S3-compatible bucket. Heron serves a finished CSV through a staff-authenticated endpoint scoped to the requesting Admin. For a PDF upload, the API stores the object, commits referral and document metadata, and schedules extraction. If the database write fails it attempts to remove the object. If queue handoff fails after commit, the worker can discover the pending document later. Extraction is local, uses text-based PDFs, and leaves staff-confirmed edits in place.

Signed webhooks and notification retry policies are described in the [workflow reference](workflows-and-api.md#email-notifications-and-webhooks). Deploy behind HTTPS, preserve the Socket.IO upgrade route, keep Redis private, and allow outbound HTTPS for public webhook destinations and SMTP for the configured relay. Back up the database and private object storage before coordinated upgrades.

## Seed options and benchmark commands

The quick start uses the normal demo seed. To choose a different reference instant, do so on the first run and use the same value on later checks:

```sh
docker compose run --rm api1 npm run db:seed:demo -- --as-of 2026-12-17T12:00:00Z
```

The seed uses the configured MySQL connection. Keep it pointed to your local or disposable database.

### Optional large referral dataset

Run the normal demo seed first. The benchmark extends the first demo organisation and is outside the standard setup:

```sh
docker compose run --rm api1 npm run db:seed:large -- --count 200000
```

Use the same arguments on a retry. The command validates committed ranges, uses a MySQL advisory lock, and resumes incomplete work. It preserves existing edits and checks the benchmark's rules and relationships. Choose an isolated development database for scale exercises.

### Optional benchmark cleanup

Inspect the proposed changes first:

```sh
docker compose run --rm api1 npm run db:seed:large:cleanup -- --dry-run
```

If the preview matches the intended benchmark dataset, the explicit `--confirm` option removes benchmark-owned records:

```sh
docker compose run --rm api1 npm run db:seed:large:cleanup -- --confirm
```

Cleanup refuses to proceed when it detects protected application edits or references. The benchmark cleanup is separate from ordinary service shutdown and leaves the original demo seed in place.

## Fresh-setup verification

Phase 11 was checked on Apple Silicon with Docker Desktop. A separate source copy included the current working tree, with a fresh environment file, fresh named volumes, and no copied dependencies or build outputs. The uncached image build, migration, demo seed, and full startup passed. A second run verified that the API refuses to start before migration and that repeated migration and demo seed commands succeed. The gateway smoke test covered staff and partner authentication, tenant isolation, PDF extraction, live updates, triage email in Mailpit, reporting, and CSV download. The large dataset benchmark remains a separate optional run.
