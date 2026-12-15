# Practical: Heron Referrals

## Step 1: Docker Compose and health checks

The backend supports authentication, PDF intake and extraction, patient matching, referral review, triage rules and decisions, and urgent booking deadlines. The frontend provides sign-in and role-based screens for organisation settings, overdue referrals, and booking. The workflow endpoints below are available through nginx.

The only required host tools are Docker Engine and Docker Compose v2.

### Build and start

From the project directory:

```sh
cp .env.example .env
# Replace all credential placeholders in .env before starting services.
docker compose build
docker compose up -d --wait mysql redis minio
docker compose run --rm api1 npm run db:migrate
docker compose up -d --wait
docker compose ps
```

`docker compose ps` should show `nginx`, `api1`, `api2`, `worker`, `frontend`, `mysql`, `redis`, `minio`, and `mailpit` as running; health-checked containers should report `healthy`.

### Test the services

Check the frontend through the nginx entry point:

```sh
docker compose exec nginx sh -c 'wget -qO- http://127.0.0.1/ | grep -q "<title>Heron Referrals</title>" && echo "Frontend served through nginx"'
```

Check API liveness and readiness through nginx:

```sh
docker compose exec nginx wget -qO- http://127.0.0.1/api/health/live
docker compose exec nginx wget -qO- http://127.0.0.1/api/health/ready
```

Liveness returns HTTP 200 and JSON with `"status":"live"`. Readiness returns HTTP 200 and JSON with `"status":"ready"` and MySQL and Redis listed as `"available"`; it returns HTTP 503 if either dependency check fails.

Verify each API instance directly:

```sh
docker compose exec api1 node -e "fetch('http://127.0.0.1:3000/health/live').then(r => r.text()).then(console.log)"
docker compose exec api2 node -e "fetch('http://127.0.0.1:3000/health/live').then(r => r.text()).then(console.log)"
```

Each response should be live and include a different container hostname in `instance`.

Confirm the worker stays up without opening an HTTP listener:

```sh
docker compose logs worker
docker compose exec worker node -e "const net=require('node:net');const s=net.connect(3000,'127.0.0.1');s.once('connect',()=>{console.error('Unexpected HTTP listener');process.exit(1)});s.once('error',e=>{if(e.code==='ECONNREFUSED'){console.log('No HTTP server is listening on port 3000');process.exit(0)}console.error(e);process.exit(1)});setTimeout(()=>process.exit(1),2000)"
```

The worker log should include `Worker mode ready; BullMQ is connected.` The listener check should print `No HTTP server is listening on port 3000`.

The worker processes PDF extraction jobs and recovers interrupted extraction attempts. The MinIO service uses the Bitnami legacy MinIO image because the upstream public image tag was unavailable during validation. Replace it with a currently maintained MinIO image source before production use.

View application and infrastructure logs:

```sh
docker compose logs --tail=100 nginx api1 api2 worker frontend mysql redis minio mailpit
```

The nginx entry point is at `http://localhost:8080` by default. Mailpit's web UI is at `http://localhost:8025`; its SMTP port is `1025`. Override these local ports in `.env` if needed. MySQL, Redis, and MinIO data are persisted in named Docker volumes. `docker compose down` stops the services without removing data; `docker compose down -v` also deletes the volumes.

## Step 2.1: Database connection and migrations

The backend exports a shared Kysely MySQL connection configured from the existing `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_DATABASE`, `MYSQL_USER`, and `MYSQL_PASSWORD` environment variables. It uses a five-connection pool. API readiness checks use this same database instance.

Run migrations explicitly from a one-off API container; API startup does not run migrations:

```sh
docker compose build api1 api2 worker
docker compose up -d
docker compose ps api1 api2 mysql
docker compose run --rm api1 npm run db:migrate
docker compose run --rm api1 npm run db:migrate
docker compose run --rm api1 npm run db:migrate:status
```

Kysely manages its own `kysely_migration` and `kysely_migration_lock` tables, so the project does not create a duplicate migration-history table. The first application migration is described in Step 2.2 below. Future timestamp-prefixed migrations belong in `backend/src/db/migrations/`.

Verify both API readiness endpoints after migration commands:

```sh
docker compose exec api1 node -e "fetch('http://127.0.0.1:3000/health/ready').then(r => r.text()).then(console.log)"
docker compose exec api2 node -e "fetch('http://127.0.0.1:3000/health/ready').then(r => r.text()).then(console.log)"
```

Both should return `"status":"ready"` with MySQL and Redis marked `"available"`. Migration command errors are printed to the command output; inspect API and MySQL logs with `docker compose logs --tail=100 api1 api2 mysql`.

## Step 2.2: Initial database schema

The initial schema migration creates only `organisations`, `users`, `organisation_settings`, and `audit_logs`. All IDs are application-generated UUID strings stored as `CHAR(36)`. Users and settings belong to an organisation; audit rows are tenant-scoped, and a non-null audit actor must belong to that same organisation. Foreign keys restrict deletion to avoid accidental loss of audit history.

Build and run the initial migration:

```sh
docker compose build api1 api2 worker
docker compose up -d
docker compose ps api1 api2 mysql
docker compose run --rm api1 npm run db:migrate
docker compose run --rm api1 npm run db:migrate:status
```

On a fresh database, the first migration run should report `Applied migration: 20261214190000_create_organisations_users_settings_audit_logs`. The status command should show that migration as `applied`. Rerunning `docker compose run --rm api1 npm run db:migrate` should report `No pending migrations.`.

Inspect the created tables, columns, indexes, and foreign keys:

```sh
docker compose exec mysql sh -c 'MYSQL_PWD="$MYSQL_PASSWORD" mysql -u"$MYSQL_USER" "$MYSQL_DATABASE" -e "SHOW TABLES; SHOW CREATE TABLE organisations\G; SHOW CREATE TABLE users\G; SHOW CREATE TABLE organisation_settings\G; SHOW CREATE TABLE audit_logs\G;"'
```

The application schema should contain those four tables plus Kysely's two migration metadata tables. No patient, referral, or other business tables are created. Check both API readiness responses with the commands in Step 2.1; both should continue to report MySQL and Redis as `available`.

## Step 2.3: Authentication and authorization

Step 2.3 adds:
- Scrypt password hashing and constant-time verification (`backend/src/auth/password.ts`).
- HS256 JWT Bearer tokens paired with Redis-backed session state (`backend/src/auth/jwt.ts`, `backend/src/auth/session.ts`) so `api1` and `api2` share session validation and revocation.
- Organisation-scoped login (`POST /api/auth/login` requiring `organisationId`, `email`, and `password`), session inspection (`GET /api/auth/me`), and logout/session revocation (`POST /api/auth/logout`).
- Authentication, role-based authorization (`admin`, `coordinator`, `clinician`), and organisation-isolation middleware/helpers (`backend/src/auth/middleware.ts`).

Configure auth settings in `.env` (see `.env.example`):
- `JWT_SECRET` (at least 32 characters)
- `JWT_ISSUER` (defaults to `heron-referrals`)
- `AUTH_SESSION_TTL_SECONDS` (defaults to `86400`)

Run the backend unit and route tests inside the API container:

```sh
docker compose exec api1 npm run test:dist
```

Or on a host with Node.js and `backend/node_modules` installed:

```sh
npm --prefix backend test
```

## Step 2.4: Audit logging foundation

Step 2.4 adds a reusable, tenant-scoped audit logging service backed by the existing `audit_logs` table:

- **Architecture**:
  - [backend/src/audit/types.ts](backend/src/audit/types.ts): Shared types for recording and paginating audit events.
  - [backend/src/audit/sanitizer.ts](backend/src/audit/sanitizer.ts): Strips secrets (`password`, `password_hash`, JWTs, session tokens, API keys) and clinical triage note fields (`triageNote`, `triage_notes`, `clinicalNotes`, etc.) before storage and on read.
  - [backend/src/audit/repository.ts](backend/src/audit/repository.ts): Kysely persistence and retrieval (`KyselyAuditRepository`) supporting optional transaction executors (`DatabaseExecutor`).
  - [backend/src/audit/service.ts](backend/src/audit/service.ts) and [backend/src/audit/instance.ts](backend/src/audit/instance.ts): `AuditService` (`record`, `recordForUser`, `getEntityHistory`) enforcing same-organisation actor validation and pagination.
  - [backend/src/audit/routes.ts](backend/src/audit/routes.ts): Admin-only `GET /api/audit-logs?entityType=...&entityId=...&page=1&pageSize=25`.

- **Recording audit events in future modules**:
  - For user-triggered actions, use `auditService.recordForUser(request.auth, { action, entityType, entityId, details }, trx)` inside the same Kysely transaction (`database.transaction().execute(async (trx) => { ... })`) so the business change and audit row commit atomically.
  - For system, worker, or API-key actions without a user actor, use `auditService.record({ organisationId, actorUserId: null, action, entityType, entityId, details }, trx)`.

- **Retrieving audit history**:
  - Use `auditService.getEntityHistory({ organisationId, entityType, entityId, page, pageSize })` or `GET /api/audit-logs` (authenticated `admin` role only). Results are filtered by the caller's `organisationId`, ordered newest-first (`created_at DESC, id DESC`), and paginated.

- **Security considerations**:
  - Never pass raw credentials, JWTs, session identifiers, or clinical triage note text into audit `details`; `sanitizeAuditDetails` excludes known sensitive keys and token/hash patterns as defense-in-depth.
  - `actor_user_id` is checked against the target `organisationId` in both `AuditService` and MySQL's composite foreign key (`audit_logs_actor_same_organisation_fk`).
  - Audit history retrieval is restricted to `admin` users and strictly isolated to `request.auth.organisationId`.

## Step 3.2: PDF upload and MinIO storage

- **Endpoint**: `POST /api/referrals/upload` (`multipart/form-data` with required field `file`).
- **Authorization**: Authenticated `coordinator` or `admin` users only (`clinician` returns `403`). Organisation scope is always taken from the authenticated user's session.
- **Validation**:
  - PDF files only (`Content-Type: application/pdf` and `%PDF-` file signature).
  - Maximum file size: 10 MB (`10485760` bytes).
  - Original filename is sanitized and stored as metadata; objects are stored under `organisations/<organisationId>/referrals/<uuid>.pdf`.
- **Storage environment variables** (configured in `.env` / `.env.example`, never committed with production secrets):
  - `S3_BUCKET` (required)
  - `S3_REGION` (defaults to `us-east-1`)
  - `S3_ENDPOINT` (set to `http://minio:9000` for local MinIO; omit for AWS S3)
  - `S3_FORCE_PATH_STYLE` (`true` for MinIO)
  - `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` (local dev credentials or IAM/environment credentials in production)

Example request:

```sh
curl -X POST http://localhost:8080/api/referrals/upload \
  -H "Authorization: Bearer <ACCESS_TOKEN>" \
  -F "file=@samples/sample-1.pdf;type=application/pdf"
```

Example `201 Created` response:

```json
{
  "referral": {
    "id": "b6d9f1a0-...",
    "organisationId": "9a1f2c3d-...",
    "patientId": null,
    "status": "received",
    "receivedAt": "2026-12-14T21:30:00.000Z",
    "version": 1,
    "createdAt": "2026-12-14T21:30:00.000Z",
    "updatedAt": "2026-12-14T21:30:00.000Z"
  },
  "document": {
    "id": "e1c2b3a4-...",
    "organisationId": "9a1f2c3d-...",
    "referralId": "b6d9f1a0-...",
    "originalFilename": "sample-1.pdf",
    "mimeType": "application/pdf",
    "fileSizeBytes": 911,
    "uploadedAt": "2026-12-14T21:30:00.000Z",
    "createdAt": "2026-12-14T21:30:00.000Z"
  }
}
```

Example error responses:
- `400 Bad Request`: `{ "error": "A PDF file is required in the \"file\" field" }` or `{ "error": "Uploaded file does not have a valid PDF signature" }`
- `413 Payload Too Large`: `{ "error": "Uploaded PDF file exceeds the 10 MB maximum size" }`
- `415 Unsupported Media Type`: `{ "error": "Only application/pdf files are allowed" }`

## Phase 3 and 4 backend API

- `PATCH /api/referrals/:id` and `POST /api/referrals/:id/patient` require the `expectedVersion` returned by referral detail. Reload on HTTP 409. Patient linking is allowed in Received. Referral field edits are allowed in Received and On Hold.
- `POST /api/referrals/:id/triage` requires `submissionRound` alongside `decision` and any comment. Use the round from the waiting list or referral detail. An outdated round returns HTTP 409.
- `GET /api/referrals/:id/submission-rounds` returns the authorized round and decision history. New submissions have immutable rule snapshots. Earlier rounds expose the information preserved in the referral, decisions and audit history. `hasRuleSnapshot` identifies rounds with a complete rule snapshot.
- Coordinators and Admins can call `POST /api/referrals/:id/documents/:documentId/retry` for a failed extraction. It returns HTTP 202 and the worker dispatches the durable request during recovery.
- Clinicians can open referrals currently waiting for their decision and referrals they previously triaged. Private notes require Clinician or Admin access to the referral and are available through the dedicated notes endpoint.

Both submit and reassignment require the current `expectedVersion` and `expectedSubmissionRound` from referral detail. Use round `0` for the first submission. Older requests receive HTTP 409 when their version or round has changed. Submissions requiring acceptance need enough active eligible voters after excluding the submitter.

Confirm urgency and specialty by explicitly sending both values in a referral PATCH. Extraction can prefill them as suggestions. Linking a patient does not confirm them. An optional referring practice participates in rules after it is explicitly saved. Drafts and on-hold referrals created before the confirmation migration require review before their next submission. Existing decisions and submitted rounds are preserved.

### Coordinated backend cutover

1. Pause write traffic and automated retries. Stop all old API writers and gracefully stop every old extraction worker, including instances outside Compose. Wait for in-flight writes to finish and verify the old processes are gone. Keep MySQL, Redis and object storage running. Keep the queue and its data.
2. Back up the database and record migration status. Build the updated artifacts and apply migrations from a one-off updated API container. Keep application traffic paused until all required cutover migrations, including the deadline backfill, are recorded as applied.
3. Start only updated APIs and workers. Check readiness, worker logs and recovery with controlled traffic before reopening writes. The updated processes check the migration ledger before serving or consuming. Older binaries can bypass the application lease and referral locking rules, so the startup check cannot make a mixed-version rollout safe.
4. If startup or verification fails, pause traffic and stop the updated writers and workers. Keep the database and queue intact while investigating. Prefer fixing forward. Dropping the round-history table would discard snapshots, and rolling back lease columns would discard in-flight attempt state.

### Recovering a partial migration

MySQL commits each DDL statement separately. If migration startup reports existing objects for a pending migration, keep all writers and migration runners stopped. Compare `db:migrate:status` and `kysely_migration` with `SHOW CREATE TABLE` and `SHOW INDEX` for the affected tables. Take a backup before schema reconciliation.

- For `20261214231000_guard_patient_creation`, verify the existing `patient_identity_guards` definition against the migration, including its composite primary key and organisation foreign key. If only `patients_organisation_dob_idx` is missing, apply only that index creation from the migration.
- For `20261214232000_add_extraction_leases`, verify each of the four lease columns against the migration, including the attempt default. If only `referral_documents_recovery_idx` is missing, apply only that index creation from the migration.
- The round-snapshot, confirmation, and deadline-schema migrations each use one DDL statement. If their objects exist but their ledger rows are missing, compare their complete definitions against their source migrations. The deadline backfill is a separate resumable migration.
- If the schema differs from the expected definitions, have the database operator reconcile it with an additive repair. Once the operator verifies that every statement for a pending migration is reflected exactly, reconcile only that migration's missing ledger entry in `kysely_migration` using its exact source filename without an extension and a UTC ISO-8601 timestamp. Do this in migration order under the exclusive maintenance window. Recheck status before invoking migrate for later pending migrations. Do not drop populated objects or blindly rerun a partial migration.

Extraction timeout aborts the S3 request and its Node response stream, and terminates the isolated PDF parser thread. The lightweight synchronous referral-letter field scan runs outside that thread and has no cancellation hook. Lease-token checks still fence database writes.

## Phase 5 settings and booking

Open the nginx entry point and sign in with your organisation ID, email, and password. Admins can open Organisation settings. Coordinators and Admins can open Booking by referral ID or follow a referral from Overdue referrals. Appointment entry uses an explicit UTC offset so the chosen time does not depend on the browser timezone. The booking API accepts the appointment start and referral version. The screen can display an existing external referral reference, while saving an appointment reference requires a backend field.

### Backend API

### Triage rules

Admins can list and create rules at `GET /api/triage-rules` and `POST /api/triage-rules`. Use `PATCH /api/triage-rules/:id` with the rule definition to edit it, `PATCH /api/triage-rules/:id/enabled` with `isEnabled` to toggle it, and `DELETE /api/triage-rules/:id` to soft-delete it. Send the IDs of all non-deleted rules, including disabled rules, in `orderedIds` to `POST /api/triage-rules/reorder`.

Rules evaluate confirmed urgency, specialty, and referring practice, plus age in whole years on the organisation-local submission date. Use `urgency`, `specialty`, `referring_practice`, or `patient_age` in the conditions. Text fields and age support `equals`, `not_equals`, and `is_one_of`. Age also supports `greater_than` and `less_than`. Text comparisons ignore case and surrounding whitespace. Set `conditionLogic` to `and` or `or`.

Only the first enabled match in Admin order applies. Set `outcomeType` to `require_acceptances`, `requiredAcceptances` to 1–3, and `eligibleGroup` to `all_clinicians`, `all_admins`, or `named_users`. The last option requires distinct active eligible `eligibleUserIds` from the organisation. Set `priority` to `low`, `normal`, `high`, or `urgent`. Alternatively use `auto_reject` with a `rejectionReason`. The default is one Clinician acceptance at Normal priority. A submitter cannot vote, and a submission that cannot reach its threshold returns HTTP 409. The deciding rule and evaluation are stored in the submission-round snapshot.

Admins can send `{ "referralId": "…" }` to `POST /api/triage-rules/preview`. Preview uses the current rule set and requires a linked patient and confirmed urgency and specialty. It uses today's organisation-local date for a new submission or resubmission and the recorded submission date for an already submitted referral. Preview performs no writes and does not reserve eligible voters. Use submission-round history to see the historical decision.

### Urgent deadlines and booking

Admins can read or update settings at `GET /api/organisation-settings` and `PATCH /api/organisation-settings`. Send `timezone` as an IANA identifier such as `Europe/London`, `urgentDeadlineBusinessHours` as a whole number from 1 through 8,760, or both. The default is UTC and 48 business hours.

When urgency is confirmed as Urgent, the API stores a deadline based on the original receipt instant. Business hours are 08:00–18:00 Monday through Friday in the organisation's timezone. Time outside that interval carries over to the next opening. Monday at 09:00 plus 48 business hours is Friday at 17:00. The Temporal polyfill resolves local workday boundaries to instants across timezone and daylight-saving changes. The calculation treats public holidays as regular weekdays. Existing deadlines survive settings edits and re-confirmation. Correcting urgency to a non-urgent value clears the active deadline.

Coordinators and Admins can book or rebook at `POST /api/referrals/:id/book` with the latest `expectedVersion` and an `appointmentAt` timestamp with an explicit offset, such as `2026-10-21T14:30:00Z`. Only Triaged and Booked referrals can be scheduled. A stale version returns HTTP 409. Referral detail and booking responses return `urgentDeadlineAt`, `bookedAt`, `appointmentAt`, `bookedAfterDeadline`, `appointmentAfterDeadline`, and `overdue`. Booking at the deadline is on time. Booking later or choosing an appointment after the deadline is allowed, and the corresponding lateness flags are recorded in the audit event.

`GET /api/referrals/overdue` returns up to 100 overdue referrals in the caller's organisation for Coordinators and Admins. Pass the returned `nextCursor` as `cursor` for the next page. A referral counts as overdue when the current instant is strictly past its deadline and it remains in an unbooked, non-final workflow state. The database query derives this from persisted timestamps, so the result does not depend on browser activity or a periodic worker update.

During the coordinated cutover, apply the schema migration and backfill before starting updated APIs or workers. The backfill calculates deadlines from receipt using the settings available at cutover for existing urgent referrals that were confirmed or previously submitted. Historical settings from before the first stored deadline are unavailable. The schema rollback drops deadline and booking timestamps, so retain a backup before using it on populated data. Phase 5 introduces no environment variables.

## Background

Heron Referrals is a B2B product that specialist outpatient clinics use to handle the referral letters family doctors send them. Coordinators upload referral letters as PDFs, the system reads them and links each one to a patient, triage rules that each clinic sets up decide which clinicians must review each referral, and coordinators book the patient in. Partner systems, such as the clinic's scheduling and patient record software, connect through a public API and webhooks.

Many clinics share one deployment, and each clinic is an **organisation** in the system. Organisations will use this with real patient data.

This practical is larger than a typical take-home. Plan your time, and tell us in your Notes what you prioritised and what you left out.

## Users

Every user belongs to one organisation and has one role:
- **Coordinator**: uploads referral letters, checks and corrects what was read from them, manages patient records, submits referrals for triage, and books appointments. Coordinators see every referral in their organisation.
- **Clinician**: triages the referrals waiting for them (accepts, rejects or puts on hold), writes triage notes, and records that a patient was seen. Clinicians see the referrals waiting for them and the ones they have already triaged.
- **Admin**: everything a Coordinator can do, plus the organisation's settings, users, triage rules, API keys and webhooks. Admins are senior clinicians, so they can read triage notes and can triage referrals when a rule asks for an Admin.

## What to build

1. **Sign-in.** Users sign in with email and password. Each user has a timezone.

2. **Patients and triage notes.** Each organisation keeps patient records with full name, date of birth and the clinic's medical record number (MRN), which is unique within the organisation. Each referral belongs to one patient. Clinicians write **triage notes** on a referral: free-text clinical details explaining their decision. Triage notes are hidden by default; only Clinicians and Admins can open them, and Coordinators and partner systems never see them.

3. **Referrals.** A Coordinator uploads a referral letter (PDF only, up to 10 MB), which creates a referral in the Received state. Files are stored in S3-compatible object storage. The time of upload is the time the referral was **received**.

4. **Letter reading.** Referral letters are text-based PDFs, such as the ones practice software emails out. After upload, each letter is read automatically: extract its text and find the patient's name, date of birth and MRN, the referring practice and doctor, the letter date and the urgency (Routine, Soon or Urgent). Suggest a specialty: Cardiology, Dermatology, Orthopaedics, Neurology, Gastroenterology or Other. Each value gets a confidence score from 0 to 1 showing how sure your extraction is of it. Users can see the processing status of each referral and correct the values.

   Letters don't share one layout, but many look like this:
   ```
   REFERRAL LETTER
   From: Dr Hannah Cole, Riverside Medical Practice
   Date: 2026-10-05

   Patient: Ada Testwell
   Date of birth: 1958-03-14
   MRN: HR-204811
   Urgency: Urgent

   Reason for referral:
   Chest pain on exertion for three weeks, worse on stairs.
   ```
   Expect variation: other labels such as "DOB", "Hospital no." or "Priority"; names written surname first ("TESTWELL, Ada"); dates written day first like "14/03/1958" or as "14 Mar 1958"; urgency given only in the text ("please see urgently"); and values that are missing altogether. You don't need to handle every layout in the world. Tell us in your Notes what yours copes with.

   Extraction must run locally inside your Docker Compose setup, with no external services or API keys. Scanned documents and photos are out of scope, so you don't need OCR.

5. **Patient matching.** When a letter is read, suggest the existing patient it belongs to: by MRN if the letter has one, otherwise by name and date of birth. Names should match however the letter writes them (capitals, surname first, extra spaces). The Coordinator confirms the suggestion or creates a new patient. An organisation must end up with exactly one record per person; the same person may exist separately in two organisations.

6. **Workflow.** A referral moves through these states:
   - **Received**: uploaded; the Coordinator checks the values, links the patient and submits it for triage.
   - **Awaiting triage**: waiting for the triage decisions the rules require (see 7).
   - **On hold**: a clinician needs more information from the referring doctor, with a comment. The Coordinator updates the referral and submits it again, and the rules are checked again.
   - **Rejected**: with a reason. This is final.
   - **Triaged**: every required clinician has accepted it, each a different person.
   - **Booked**: a Coordinator has booked an appointment date and time. It can be rebooked.
   - **Seen**: a Clinician, an Admin, or a partner system through the API, records that the patient attended, with an appointment reference. This is final.

   Nobody can triage a referral they submitted for triage. Admins can reassign a waiting referral's triage to a different clinician, for example when someone is on leave.

7. **Triage rules.** Admins set up their organisation's triage rules in the app, without code changes. Each rule has:
   - **Conditions** on the referral's urgency, specialty, referring practice, or the patient's age in whole years on the day of submission (in the organisation's timezone). The operators are equals, does not equal, greater than, less than and is one of. A rule's conditions are combined with either AND or OR.
   - **One outcome**: either *require N acceptances* (1 to 3) from a group (all Clinicians, all Admins, or named users), with a priority of Low, Normal, High or Urgent; or *reject automatically* with a reason.

   Rules are checked when a referral is submitted for triage, in the order the Admin puts them in, and the first rule that matches decides. If none match, the referral needs one acceptance from any Clinician, at Normal priority. Admins can add, edit, reorder, turn off and delete rules. Each referral shows which rule decided its triage.

8. **Urgent booking deadline.** An Urgent referral must be seen within a number of **business hours** of being received: 48 by default, set per organisation. Business hours are Monday to Friday, 08:00 to 18:00, in the organisation's timezone; time outside them doesn't count, and a referral received outside them starts counting at the next opening. For example, a referral received on a Monday at 09:00 has a deadline of Friday 17:00 that week.
   - The **deadline** is shown on the referral and on the booking screen.
   - Booking an appointment that starts after the deadline is allowed but must be clearly marked as late.
   - An Urgent referral that isn't booked yet is **overdue** once the deadline has passed.

   Public holidays are out of scope.

9. **Referral list.** Users can filter referrals by state, clinician, specialty, urgency and date range, sort them, and page through them. Overdue referrals are marked. Each referral has a detail view with its values, letter, patient, triage decisions and history.

10. **Live updates.** When a referral changes, everyone looking at the list or at that referral sees the change without reloading. The detail page shows who else is viewing the referral right now. If a user saves changes to a referral that someone else has changed since they opened it, don't overwrite the other person's changes: tell the user and let them reload.

11. **Public API.** Admins create API keys for partner systems, choosing read-only or read-write access, and can revoke them. With a key, a partner can:
    - list referrals (filtered by state and by "changed since") and get one referral;
    - create a referral by uploading a PDF, with an optional external reference;
    - record that the patient of a Booked referral was seen, with an appointment reference.

    Lists use cursor-based pagination. Each key is limited to a request rate you choose and document; past it, the API answers 429. Publish an OpenAPI description of the API.

12. **Webhooks.** Admins can register URLs to be notified of the events `referral.status_changed`, `referral.triaged` and `referral.booked`, for example to update the clinic's patient record system.

13. **Email notifications.**
    - Clinicians are emailed when a referral needs their triage.
    - The Coordinator who submitted a referral is emailed when it is rejected or put on hold.
    - All Admins are emailed when an Urgent referral passes its deadline without being booked.

14. **Reports.** For Admins:
    - Urgent referrals per month: how many were seen by their deadline, and how many weren't;
    - referrals received by specialty per month;
    - average days from received to booked, per specialty.

    Reports can be filtered by date range. Any filtered referral list can be exported to CSV; organisations can have hundreds of thousands of referrals, so the export may take a while, and the user downloads the file when it is ready.

15. **Audit history.** Admins can see who changed what, and when: on each referral, on patient records, on triage rules and on API keys, and every time someone opens triage notes. Changes made through the public API show which key made them.

16. **Organisation settings.** Timezone and the urgent booking deadline in business hours.

## If you have time

These are optional. Pick any, or something else you think matters:
- previewing which existing referrals a draft rule would match before saving it;
- a webhook delivery log, with a way to send a delivery again;
- an admin view of processing failures;
- a metrics endpoint;
- comments on referrals with @mentions.

## What we provide

This brief and a `samples/` folder with three example referral letters as text-based PDFs. They are a starting point, not a test set: make more of your own to cover the variations described above. A word processor or a browser's print-to-PDF will produce text-based PDFs. All patient details in the samples are made up; use made-up data in yours too.

## Technical requirements

- The backend uses Node.js, TypeScript, Express and MySQL 8. The frontend uses React and TypeScript. Use any other libraries you like, and add Redis if you need it.
- Everything runs with Docker Compose. That includes the API, the frontend, MySQL, S3-compatible storage (MinIO or LocalStack), a local SMTP catcher such as Mailpit, and anything else you add.
- In production we run several copies of the API behind a load balancer, plus one or more background workers. Your Compose setup must do the same: **at least two API containers behind one entry point** (for example nginx), so we can test the app that way.
- The load balancer needs a liveness endpoint and a readiness endpoint.
- Write the code so it could run on AWS in production: use the AWS SDK for storage, and keep all configuration in environment variables.
- Provide a seed command that creates **two organisations, each with at least one user of every role**, plus patients, a few triage rules and enough referrals in different states to make the app meaningful to explore.
- Provide a second command that loads **200,000 referrals** into the first organisation, so we can try the app at a realistic size. It should finish in under 10 minutes.

## How we will run it

We will run **exactly the commands in your README**, in order, on a clean Ubuntu 24.04 (x86_64) machine that has only Docker Engine 27 and Docker Compose v2 installed. Nothing else is installed: no Node and no make.

If the application does not start this way, the submission is not evaluated. Please test it from a fresh clone before you submit.

## What to submit

Submit a GitHub repository and give us access by the deadline in your invitation. The README must include:
- the setup, seed and large-data commands;
- the demo login for each seeded user, and how to get an API key for each organisation;
- where to find the OpenAPI description;
- how to run your tests;
- a **Notes** section, where you can tell us anything you want about your work.

## AI tools

Use any AI tools you like; we expect you to. If you want, you can include your AI session transcripts or prompts in the repo.
