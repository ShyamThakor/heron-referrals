# Heron Referrals

Heron Referrals is a multi-tenant workflow application for specialist clinics. It takes PDF referral letters through intake, patient linking, rule-based triage, booking, and attendance. Staff use a React web app and a staff API. Partner systems use API keys and signed webhooks. Admins manage staff and integrations, inspect audit history, run reports, and request CSV exports.

## Architecture

| Service | Purpose |
| --- | --- |
| Nginx gateway | Provides one origin for the frontend, `/api/` requests, and Socket.IO WebSockets |
| Frontend | React, TypeScript, and Vite. The Compose image serves the production build with Nginx. |
| `api1`, `api2` | Express and TypeScript API replicas using Kysely for MySQL. Both share Redis sessions and live update infrastructure. |
| `worker` | Same backend image in worker mode. BullMQ runs PDF text extraction, notifications, webhook delivery, and CSV generation. |
| MySQL 8, Redis 7 | MySQL stores tenant data, audit logs, and durable work records. Redis handles BullMQ, sessions, partner rate limits, and live updates. |
| MinIO, Mailpit | MinIO stores private PDFs and export files. Mailpit captures development email. |

The database, Redis, and MinIO use project-scoped named volumes. The gateway and Mailpit publish host ports. MySQL, Redis, MinIO, and the API replicas communicate inside the Compose network.

## Quick start

**Evaluator environment.** Ubuntu 24.04 x86-64, Docker Engine 27 and the Docker Compose v2 plugin. From a fresh checkout, follow the four steps below in order. The Node.js build image provides Node.js and npm. Setup requires no host Node.js, npm, or Make. Builds need access to the container image and npm registries. Docker Desktop is an option on macOS and Windows. Dockerfiles and the [Docker-only tests](#docker-only-tests) use Node.js 22.

### 1. Configure the environment

Run from the repository root:

```sh
cp .env.example .env
```

Replace the credential placeholders in `.env`. Use separate values for `MYSQL_PASSWORD` and `MYSQL_ROOT_PASSWORD`. Match `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` to `MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD` for local MinIO. Set `JWT_SECRET` to a unique random value of at least 32 characters. Keep the service hostnames from the template when using Compose. See [environment configuration](docs/operations.md#environment-configuration) for optional SMTP and webhook settings.

### 2. Build and start dependencies

```sh
docker compose config --quiet
docker compose build
docker compose up -d --wait mysql redis minio
```

### 3. Migrate and seed demo data

```sh
docker compose run --rm api1 npm run db:migrate
docker compose run --rm api1 npm run db:seed:demo
```

Run migrations before starting the API replicas and worker. Startup checks the Kysely migration ledger. See [database migration and rollout](docs/operations.md#database-migration-and-rollout) for updating an existing deployment.

### 4. Start and open the application

```sh
docker compose up -d --wait
docker compose ps
```

Open [Heron Referrals](http://localhost:8080) and sign in with a [demo account](#demo-accounts). Open [Mailpit](http://localhost:8025) to view development email. Mailpit also publishes SMTP on port 1025. Change the host ports through `HTTP_PORT`, `MAILPIT_HTTP_PORT`, and `MAILPIT_SMTP_PORT`. When you change `HTTP_PORT`, use the new port for the frontend and API URLs.

### Object storage

Local Compose starts MinIO and waits for its health check before starting the APIs and worker. It sets `STORAGE_PROVIDER=minio` on all three backend services. They use the same AWS SDK v3 client configuration, with path-style requests to `S3_ENDPOINT` and the bucket named by `S3_BUCKET`. Set `AWS_REGION`, `S3_ACCESS_KEY_ID`, and `S3_SECRET_ACCESS_KEY` using the values in the template as a guide. The local storage credentials match the MinIO account. MinIO mode checks the bucket at startup and creates it if missing. Local development requires no AWS account.

The local storage settings in [`.env.example`](.env.example) are:

| Variable | Local value or purpose |
| --- | --- |
| `STORAGE_PROVIDER` | `minio`, set on the backend containers by Docker Compose |
| `S3_ENDPOINT` | `http://minio:9000` on the Compose network |
| `AWS_REGION` | `us-east-1` in the template. The backend also accepts `S3_REGION` as a fallback. |
| `S3_BUCKET` | MinIO bucket name, such as `heron-referrals-example` |
| `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD` | Account credentials used by the local MinIO container |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Backend credentials. Match them to `MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD`. |
| `S3_FORCE_PATH_STYLE` | Optional. Defaults to `true` for MinIO. |

To verify PDF storage, sign in as a demo Coordinator, choose **New referral**, and upload `samples/sample-1.pdf`. Wait for extraction to complete, then open the referral letter preview and download the PDF. Compare the downloaded file to the sample. Both actions retrieve the private object through the authenticated API.

### Production object storage

Deploy the same backend image as API and worker workloads in your production environment. The supplied Compose stack is for local development. Configure each API replica and worker with the same production bucket and region.

```dotenv
STORAGE_PROVIDER=s3
AWS_REGION=ap-south-1
S3_BUCKET=your-production-bucket
```

Provision a private general-purpose AWS S3 bucket in that region before starting the workloads and enable S3 Block Public Access. The same AWS SDK v3 storage service uses the AWS regional endpoint. Production needs no MinIO service or custom endpoint. The application accepts `S3_REGION` as a fallback for existing deployments.

Attach an IAM role to each workload, such as an ECS task role or an EC2 instance role. The AWS SDK resolves and refreshes credentials through its [default Node.js credential provider chain](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/setting-credentials-node.html). Leave static credential variables unset when using workload roles.

Scope the role to `s3:ListBucket` on the bucket ARN for the startup bucket check, and `s3:GetObject`, `s3:PutObject`, and `s3:DeleteObject` on the application object prefixes `organisations/*/referrals/*` and `organisations/*/exports/*` within that bucket. Grant the corresponding KMS permissions if using a customer-managed KMS key. Provision the bucket through deployment infrastructure. The runtime role needs no bucket creation permissions. [AWS HeadBucket permissions](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/client/s3/command/HeadBucketCommand/)

The backend serves private PDF previews, downloads, and CSV export downloads through its authenticated API. CloudFront is optional.

### Switch storage providers

- **Use AWS S3 in production.** Set `STORAGE_PROVIDER=s3`, `AWS_REGION` to the bucket's region, and `S3_BUCKET` to the pre-created bucket name in the production environment of every API replica and worker. Attach the IAM roles, leave the MinIO endpoint, path-style setting, and storage credentials unset, and redeploy the backend workloads.
- **Use MinIO locally.** Follow the Compose quick start. The supplied Compose file sets `STORAGE_PROVIDER=minio` directly on its backend containers. Apply local storage setting changes with `docker compose up -d --wait`.

Both modes use the same application code and AWS SDK v3. If you switch providers for an existing deployment and keep its database, copy the stored objects to the destination bucket under their existing keys before switching the workloads. The database references those keys.

### Load 200,000 referrals

Run this separate benchmark in a disposable Compose project with dedicated volumes, after applying migrations and running the demo seed. It extends the first demo organisation.

```sh
docker compose run --rm api1 npm run db:seed:large -- --count 200000
```

#### Optional benchmark cleanup

If you plan to clean up the benchmark records, stop the worker before running the large seed so the overdue scanner leaves those records untouched. Keep the worker stopped during cleanup. Preview the cleanup first:

```sh
docker compose run --rm api1 npm run db:seed:large:cleanup -- --dry-run
```

**Data deletion.** `docker compose run --rm api1 npm run db:seed:large:cleanup -- --confirm` deletes benchmark data. Run it only in the disposable benchmark project after reviewing the dry run. Cleanup refuses application edits or protected references. See the [benchmark and cleanup instructions](docs/operations.md#optional-large-referral-dataset).

### Check the running services

```sh
docker compose exec -T nginx wget -qO- http://127.0.0.1/nginx-health
docker compose exec -T nginx wget -qO- http://127.0.0.1/api/health/live
docker compose exec -T nginx wget -qO- http://127.0.0.1/api/health/ready
docker compose logs --tail=30 worker
docker compose run --rm api1 npm run db:migrate:status
```

The gateway health check returns `ok`. API liveness identifies the serving replica. Readiness returns HTTP 200 when MySQL and Redis are available. Look for `Worker mode ready; BullMQ is connected.` in the worker logs. An upload reaching `completed` confirms the worker can read from MinIO and process an extraction job.

### Demo accounts

These synthetic local accounts are created by `db:seed:demo`. All listed accounts use the fixture password `HeronLocalDemo!2026`. Sign in with the email and password. The organisation IDs below identify the demo tenants for reference.

| Organisation and timezone | Organisation ID | Admin | Coordinator | Clinicians |
| --- | --- | --- | --- | --- |
| Demo Brook Clinic · Europe/London | `281f8d6e-c377-82e3-a0a5-38ac64b8b796` | `admin@brook.example.org` | `coordinator@brook.example.org` | `clinician1@brook.example.org`, `clinician2@brook.example.org` |
| Demo Vale Clinic · Asia/Kolkata | `bb81ca08-dcde-800c-983c-1e86d855caac` | `admin@vale.example.org` | `coordinator@vale.example.org` | `clinician1@vale.example.org`, `clinician2@vale.example.org` |

Each clinic starts with 18 synthetic patients and 24 referrals that cover all seven workflow states. The default seed uses `2026-12-15T12:00:00.000Z` as its reference instant. Repeating the same seed checks the existing fixture and preserves edits. See [seed options and benchmark commands](docs/operations.md#seed-options-and-benchmark-commands) for a different first-run reference instant and the optional large dataset.

### Start, rebuild, and stop

`docker compose up -d --wait` starts the frontend, gateway, both API instances (`APP_MODE=api`), and the worker (`APP_MODE=worker`) along with their dependencies. Use the same command after stopping the services. For code changes that need no schema changes, run `docker compose build` and then `docker compose up -d --wait`. Apply the coordinated rollout procedure when the change includes migrations. Compose builds the frontend into a static bundle, so rebuild to pick up frontend source edits.

```sh
docker compose stop
```

Stopping leaves the MySQL, Redis, and MinIO volumes available for the next run. **Avoid `docker compose down --volumes` (or `-v`) unless you intend to delete those volumes and their data.** [Docker Compose volume removal](https://docs.docker.com/reference/cli/docker/compose/down/)

## Roles and screens

| Role | Main capabilities |
| --- | --- |
| Clinician | View referrals currently eligible for their triage or referrals on which they recorded a decision. Review referrals, record decisions and attendance, and open or write private triage notes where authorized. |
| Coordinator | Work with organisation-wide referrals, upload letters, link patients, edit and submit referrals, and schedule or rebook appointments. |
| Admin | Coordinator capabilities plus triage when eligible, reassignment, organisation settings, staff roles and activation, triage rules, partner keys, webhooks, audit history, reports, and CSV exports. |

The server enforces these permissions. The frontend includes sign-in, referral browsing and detail, booking, overdue referrals, and the Admin screens. Coordinators can upload a PDF from **New referral** and complete review, patient linking and submission in the browser. Eligible reviewers can record decisions and attendance from referral detail. Admins can reassign a waiting referral there. See the [workflow reference](docs/workflows-and-api.md#staff-referral-workflow) for request details.

## Workflows and integrations

- **Referrals.** The worker extracts suggestions from text-based PDFs kept in private object storage. Staff confirm fields and link a patient before submission. The rule engine uses the first matching enabled rule, otherwise it requires one Clinician acceptance. Urgent deadlines use organisation-local business hours. See [PDF upload](docs/workflows-and-api.md#pdf-upload-and-private-storage) and [triage rules](docs/workflows-and-api.md#triage-rules).
- **Partner API.** Fetch the [public OpenAPI JSON](http://localhost:8080/api/v1/openapi.json) from `/api/v1/openapi.json`. The Partner API supports referral listing and detail, PDF submission, and attendance for booked referrals.
- **Email and webhooks.** Workers email eligible triage reviewers, coordinators whose submissions are put on hold or rejected, and Admins when urgent referrals miss their booking deadline. Review local messages in Mailpit. In **Integrations → Webhooks**, an Admin can register a publicly reachable HTTPS URL and subscribe to `referral.status_changed`, `referral.triaged`, and `referral.booked`. See [events, signatures, and retries](docs/workflows-and-api.md#email-notifications-and-webhooks).
- **Live updates and conflicts.** Authenticated Socket.IO connections refresh authorized lists and details and show viewers. Reconnected clients refresh from HTTP. Stale versioned edits return `409`, and the booking form retains the draft for explicit review. See [live updates and edit conflicts](docs/workflows-and-api.md#live-updates-and-edit-conflicts).
- **Reports and exports.** Admin reports use organisation-timezone receipt cohorts. From the referral list, Admins can apply filters and queue a CSV. Open **CSV exports** to check job status and download the ready file. See [metrics, CSV security, and administration](docs/workflows-and-api.md#reports-csv-exports-and-administration).

### Obtain API keys for both organisations

1. Sign in as `admin@brook.example.org` using the [demo password](#demo-accounts). Open **Integrations → Partner API keys**.
2. Select **Read-only** for listing and viewing referrals or **Read-write** to also upload PDFs and record attendance. Click **Create key**, then copy the secret from **New secret (shown once)**. Use it in the `X-API-Key` request header for Demo Brook Clinic.
3. Sign out and sign in as `admin@vale.example.org` with the same demo password. Repeat the steps to obtain a separate key for Demo Vale Clinic.

For scripted setup, the staff endpoint is `POST /api/partner-api-keys`. Authenticate with the Admin's bearer token for the organisation and send a JSON body with `scope` set to `read-only` or `read-write`. [Staff key-management example](docs/workflows-and-api.md#partner-api)

## Development checks and production builds

### Docker-only tests

Run from the repository root. This starts a disposable Node.js container with the locked dependencies and the synthetic PDF fixtures. The default suites run without starting the application stack. The opt-in live integration tests require a separate service stack.

```sh
tar -cf - \
  backend/package.json backend/package-lock.json backend/tsconfig.json backend/tsconfig.test.json backend/src backend/tests \
  frontend/package.json frontend/package-lock.json frontend/tsconfig.json frontend/index.html frontend/src frontend/tests \
  samples \
  | docker run --rm -i node:22-alpine sh -ec '
    mkdir /workspace
    tar -xf - -C /workspace
    cd /workspace
    npm --prefix backend ci --no-audit --no-fund
    npm --prefix frontend ci --no-audit --no-fund
    npm --prefix backend test
    npm --prefix frontend test
  '
```

### Host-side checks

Host-side checks use Node.js 22 or 24 and npm. Each project has its own lockfile. Run from the repository root:

```sh
npm --prefix backend ci --no-audit --no-fund
npm --prefix frontend ci --no-audit --no-fund
npm --prefix backend test
npm --prefix frontend test
./backend/node_modules/.bin/tsc --noEmit -p backend/tsconfig.json
./backend/node_modules/.bin/tsc --noEmit -p backend/tsconfig.test.json
./frontend/node_modules/.bin/tsc --noEmit -p frontend/tsconfig.json
npm --prefix backend run build
npm --prefix frontend run build
```

The backend test script builds the app and tests before invoking Node's test runner. Live integration cases require an isolated service stack and skip by default. Frontend tests run against a DOM test harness. Neither package defines a lint script. Build outputs are `backend/dist` and `frontend/dist`. Use `docker compose build` to build the runtime images.

The runtime backend image prunes development dependencies. Run the full test command from a checkout with its lockfile-installed development dependencies.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Compose reports a missing variable or a short signing secret | Check the local `.env` against `.env.example` and run `docker compose config --quiet`. Keep the MySQL and JWT credentials consistent across API replicas and the worker. |
| API or worker exits during startup | Start MySQL, Redis, and MinIO and run the migration command. Check `db:migrate:status` and the service logs. |
| A host port is already in use | Choose free values for `HTTP_PORT`, `MAILPIT_HTTP_PORT`, and `MAILPIT_SMTP_PORT` as needed, then recreate the affected services with Compose. |
| Sign-in fails after changing database credentials | MySQL initialization variables apply on the first startup of its data volume. Use the credentials configured in the existing database, or have the database operator rotate them in place. |
| A document or CSV stays pending | Check worker, Redis, MySQL, and MinIO logs and readiness. Check that the API and worker use the same database, Redis endpoint, and bucket. |
| No mail appears in Mailpit | Check worker logs and SMTP configuration. The worker defaults to `mailpit:1025` inside Compose. The host SMTP port is separate. |
| Live updates do not connect | Check that the gateway forwards WebSocket upgrades on `/api/socket.io/` and that all replicas share Redis. HTTP refresh remains available. |

```sh
docker compose logs --tail=100 nginx api1 api2 worker frontend mysql redis minio mailpit
```

See [Operations](docs/operations.md) for deployment settings, queue behavior, migration recovery, and the optional benchmark commands.

## Notes

- PDFs need a readable text layer. The extraction worker does not run OCR. It recognizes common referral headings and aliases, day-first dates, surname-first names, and urgency inferred from phrases. Staff review suggestions and complete missing or uncertain fields. The upload limit is 10 MiB.
- Urgent deadline calculations use weekdays only and treat public holidays as ordinary weekdays.
- The supplied Compose stack is for local development. Configure HTTPS, a private Redis network, production credentials and mail transport, database and object storage backups, and a shared webhook encryption key before deployment.
- Live Socket.IO messages trigger HTTP refreshes. The application does not replay missed signals. Webhook consumers should deduplicate stable event IDs across retries.
- Optional rule previews over existing referrals, webhook replay, a failed-processing dashboard, metrics, and mentions were omitted.
- The [original product brief](docs/product-brief.md) is retained separately from the setup and implementation reference.
