# Heron Referrals final verification

## Scope and readiness

The fresh Ubuntu x86-64 Compose setup and the 200,000-referral timing requirement passed at revision `52d76bb`. The Ubuntu run covered startup, data setup and selected API checks. The earlier macOS ARM64 verification and Chromium coverage are recorded separately.

## Fresh Ubuntu EC2 verification

**Environment.** Ubuntu Server 24.04.5 LTS, x86-64, on EC2 `t3.large` with 2 vCPUs and 8 GiB RAM. Docker Engine 27.5.1 and Docker Compose 2.40.3. Tested revision `52d76bb`.

| Check | Observed result |
| --- | --- |
| Fresh clone and startup | Cloned the public GitHub repository and started the application with Docker Compose. The host needed neither Node.js nor Make. |
| Service health | All nine services were healthy, including both API replicas. Services were `api1`, `api2`, `frontend`, `nginx`, `mysql`, `redis`, `minio`, `mailpit` and `worker`. |
| Gateway and readiness | Frontend and API liveness through Nginx each returned HTTP 200. API readiness returned HTTP 200 and reported MySQL and Redis available. |
| Migrations and demo seed | All 22 migrations applied successfully. The demo seed created both organisations and their demo users. |
| Large seed | Inserted 200,000 referrals in **209.7 seconds** according to the seeder and **212.159 seconds wall-clock** (about 3m32s), meeting the under-ten-minute requirement. |
| Database counts | Brook had **200,024 referrals** (200,000 benchmark plus 24 demo). Vale had **24 referrals**. |
| Authentication and referral list | Brook Admin signed in successfully. The referrals API returned HTTP 200. |
| Cursor pagination | Pages one and two each returned 25 records, with no duplicate records between them. |
| Cross-tenant access | Brook Admin requested a known Vale referral ID and received HTTP 404 with `Referral not found`. |
| Filters | Status, specialty and urgency checks each returned HTTP 200. Every returned record matched the requested filter. |

Pagination evidence covers the first two pages. Filter evidence covers the records returned by the tested requests and leaves result completeness unverified. These checks leave full end-to-end coverage, exhaustive performance and security testing, and live AWS S3 verification outside the scope of the Ubuntu run.

## Earlier macOS ARM64 verification

The earlier GitHub clone was at `a25b6aa8cc984918fe33edbcbe445139fbe572dc`, which contains application commit `8562fada08b562ec7b2115eccfe603d5b7c8d8f4`. The [original assignment](docs/product-brief.md) was the source of truth. This run used macOS ARM64 with Docker Desktop's Linux ARM64 engine, Docker Engine 29.6.2 and Compose v5.3.1. The npm regression and Chromium checks were separate phases of that verification.

### Clone, Docker, migrations and seed

| Check | Observed result |
| --- | --- |
| GitHub clone and content | Fresh clone at the exact merge revision. 226 tracked paths. Original application history remains present. |
| Docker and services | Built API, worker and frontend images. Nginx, API1, API2, worker, frontend, MySQL 8, Redis, MinIO and Mailpit reached healthy. Both replica IDs were observed through Nginx. Gateway HTTP, liveness, readiness and Mailpit HTTP passed. Mailpit SMTP and worker behavior were verified by live delivery and PDF extraction. |
| Empty database and migration ledger | Startup before migration returned a nonzero exit on the absent schema. All 22 migrations applied on the fresh database and were recorded by migration status. The partially applied cutover case is covered in the migration suite. |
| Demo seed and isolation | Fresh demo seed created both organisations. Seed tests verify four users spanning all three roles, 18 patients, three rules, and 24 referrals covering seven states per tenant. Live sessions exercised role login, and the live partner suite created and exercised credentials for both organisations. Cross-tenant referral, private document, key, webhook and export denial were tested. |
| Restart and persistence | Stopped and restarted the disposable stack with the existing project volumes, then obtained the same referral, completed extraction state and PDF bytes through a fresh session. All nine services regained health. |
| Local MinIO | The AWS SDK live test uploaded a fixture, retrieved identical bytes, denied anonymous access, deleted the fixture and verified it was missing. Live staff upload ran on the application API, finished extraction in the worker and retrieved identical PDF bytes through the authenticated file route. |

### 200,000-referral load test

The documented command committed **200,000 referrals in 280.6 seconds**, **282 seconds elapsed** on the ARM64 Docker host, below the ten-minute limit. SQL independently counted all 200,000 deterministic generated referral IDs in the first organisation and found 400 completed batches. The seed reported no SQL errors. The first tenant held **200,043** referrals immediately after seeding, including demo and live workflow fixtures. A later count after supplemental workflow tests showed **200,049** first-tenant referrals and **26** second-tenant referrals. The second-tenant figure uses the actual second demo organisation ID. An initial verifier queried the wrong seed ordinal and a retry overlapped service downtime. The corrected query succeeded after the stack was healthy. All generated IDs and all 400 batch markers belong to the first tenant.

Four HTTP cursor pages returned 200 distinct Booked referrals in ascending receipt order in **241 ms** total. The foreign tenant received HTTP 404 for a sampled first-tenant referral. EXPLAIN selected `referrals_organisation_status_received_idx`; the separate 200,000-row reports/CSV suite also verified the report/date-range index plans and streamed 200,000 data rows. During the seed a cgroup sample reported a MySQL peak of 1,385,136,128 bytes to that point; Docker reported 862.8 MiB working-set usage after the seed against a 7.75 GiB limit. These are observations for the tested host.

### Regression and live test results

| Suite | Result |
| --- | --- |
| Backend standard | 240 tests, **234 passed**, 0 failed, 6 environment-gated skips. All six opt-in cases ran separately in this verification. Suite includes roles, matching and confirmation, extraction retry and duplicate protection, decisions and transitions, reports, audit, error handling and validation. |
| Backend live | **6 passed, 0 failed, 0 skipped**. MinIO 1, partner 1, cross-replica 1, Mailpit/webhook/SMTP 2, and reporting/CSV 1. The reporting test used its own 200,000-row fixture and verified counts and index plans. |
| Frontend standard | **31 passed**, 0 failed, 0 skipped. DOM tests cover filters, cursor navigation, date selectors, form and request errors, loading and live conflicts. |
| TypeScript and build | Backend and frontend explicit TypeScript checks passed. Backend build and test compilation passed. Frontend production build passed with an existing generated entry-chunk size warning. |
| Browser evidence | The earlier Chromium runs covered intake, clinical workflows, booking and Admin operations. Initial harness failures involving the mail inbox, a confirmation dialog and a date selector passed on corrected reruns. |

The [later E2E report](HERON_E2E_TEST_REPORT.md) supersedes this report’s browser coverage summary. It records **11 passing final Chromium workflow runs** at application revision `1095737`, including five new Playwright cases executed from the working tree, with **PARTIAL** overall coverage. This earlier clone used standalone browser harnesses outside the checkout. The later run repeated four opt-in integration cases. The six live results above belong to this earlier run and include the standalone MinIO deletion and 200,000-row CSV suites.

## Original requirements matrix

| Requirement | Implemented | Tested | Evidence | Status |
| --- | --- | --- | --- | --- |
| 1. Email/password sign-in, one tenant and role per user, individual timezone | Yes. `backend/src/auth/{routes,repository,middleware,session}.ts`, `backend/src/users/admin.ts`, `frontend/src/pages/SignInPage.tsx` | Yes | Auth suites, actual demo logins and Redis session tests; browser roles signed in. | PASS |
| 2. Tenant patients and private clinical notes | Yes. `backend/src/db/migrations/20261214211500_create_patients_referrals_documents.ts`, `backend/src/referrals/review-service.ts`, `backend/src/triage/triage-service.ts`, `frontend/src/components/ReferralDetailSections.tsx` | Yes | Matching and access suites; Clinician browser tested note creation, editing and audit. Coordinator browser confirmed linking and private-note denial. | PASS |
| 3. Coordinator PDF-only upload, 10 MB limit, private storage, Received timestamp | Yes. `backend/src/referrals/{routes,pdf-validation,upload-service,repository}.ts`, `backend/src/storage/s3.ts`, `frontend/src/pages/ReferralUploadPage.tsx` | Yes | Coordinator browser checked PDF type, spoofed signatures and 10 MiB rejection; live private MinIO and staff upload/download passed. | PASS |
| 4. Local text extraction, eight suggestions, confidence, processing and correction | Yes. `backend/src/extraction/{pdf-text,letter-parser,processor}.ts`, `backend/src/worker/worker.ts`, `frontend/src/pages/ReferralIntakePage.tsx` | Yes | parser and PDF-text suites plus actual worker extraction and Coordinator correction/retry flow. Two additional in-memory synthetic variation PDFs passed against the cloned build. | PASS |
| 5. Suggest patient by MRN or normalized name and DOB; confirm or create | Yes. `backend/src/patients/matching.ts`, `backend/src/referrals/review-service.ts`, `backend/src/db/migrations/20261214231000_guard_patient_creation.ts`, `frontend/src/pages/ReferralIntakePage.tsx` | Yes | Both matching paths, explicit link and synthetic patient creation in Coordinator browser plus matching and review suites. | PASS |
| 6. Seven states, hold/resubmit, final states, booking/rebooking, staff and partner Seen, reassignment | Yes. `backend/src/referrals/{workflow,booking,attendance}.ts`, `backend/src/triage/triage-service.ts`, `frontend/src/components/{ClinicalActions,ReferralReassignment}.tsx` | Yes | Coordinator intake, Clinician hold/reject/accept, attendance, staff booking/rebooking and live partner Seen. Rule and conflict suites exercised stale writes and valid transitions. | PASS |
| 7. Admin-managed ordered triage rules | Yes. `backend/src/triage/{rules-engine,rule-service,rule-routes}.ts`, `frontend/src/pages/TriageRulesPage.tsx` | Yes | Browser created and edited a triage rule. Rule engine, rule service, Phase 5 rules, triage service and frontend tests. Cases include AND/OR, operators, organisation-local age, first match, auto-rejection and distinct reviewer thresholds. | PASS |
| 8. Urgent 48-business-hour default, timezone, late bookings and overdue | Yes. `backend/src/referrals/{business-hours,booking}.ts`, `frontend/src/pages/{BookingPage,OverduePage}.tsx` | Yes | Business-hour and booking tests and browser late-booking flow. Public holidays are outside the brief. | PASS |
| 9. Filtered, sorted, paginated referral list and full detail | Yes. `backend/src/referrals/{list-query,list-service,list-routes,review-service}.ts`, `frontend/src/pages/ReferralListPage.tsx`, `frontend/src/components/ReferralDetailSections.tsx` | Yes | List, cursor, frontend and document access suites; browser detail and extraction; live partner paging. The standalone scale results are recorded separately. | PASS |
| 10. Live list/detail, viewer presence and concurrent requests | Yes. `backend/src/live/server.ts`, `backend/src/notifications/runtime.ts`, `backend/src/referrals/version-conflict.ts`, `frontend/src/app/live.tsx` | Yes | real MySQL/Redis two-replica Socket.IO suite plus DOM and concurrency tests for authorized presence, stale writes and refresh. | PASS |
| 11. Partner API keys, operations, cursor, limit and OpenAPI | Yes. `backend/src/partner/{routes,keys,referrals,rate-limit,openapi}.ts`, `frontend/src/pages/IntegrationsPage.tsx` | Yes | live two-replica partner test covered scoped issue/revoke, filters, changed-since, cursor binding, upload, Seen, tenant denial, 429 and machine-readable contract. | PASS |
| 12. Admin registrations and three webhook events | Yes. `backend/src/notifications/{webhook-routes,webhook-signing,events,runtime}.ts`, `frontend/src/pages/IntegrationsPage.tsx` | Yes | delivery and webhook suites and isolated TLS receiver checked signature, retry, stable event identity, tenant scope and permanent failure. | PASS |
| 13. Assignment, hold/rejection and overdue email | Yes. `backend/src/notifications/{events,runtime}.ts`, `backend/src/worker/worker.ts`, Compose Mailpit | Yes | Mailpit integration checked triage, hold, rejection and overdue delivery; SMTP 450/550 classification tested. | PASS |
| 14. Three Admin reports and asynchronous filtered CSV | Yes. `backend/src/reports/{routes,service}.ts`, `backend/src/exports/{routes,service,csv,runtime}.ts`, `frontend/src/pages/{ReportsPage,ExportsPage}.tsx` | Yes | report/CSV integration measured all three calculations, filtering, independent export generation and private streaming of 200,000 data rows; DOM reporting controls passed. | PASS |
| 15. Admin audit history and actor attribution | Yes. `backend/src/audit/{routes,service,sanitizer}.ts`, workflow services, `frontend/src/pages/AuditPage.tsx` | Yes | actor and entity tests, private note browser audit, live partner key attribution and audit sanitizer tests. | PASS |
| 16. Tenant timezone and urgent duration settings | Yes. `backend/src/organisations/{settings,settings-routes}.ts`, `frontend/src/pages/SettingsPage.tsx` | Yes | settings/booking coverage and responsive browser settings save and restore. Weekday opening hours are fixed under the brief. | PASS |

| Technical or submission requirement | Evidence | Status |
| --- | --- | --- |
| Node.js, TypeScript, Express and MySQL 8 backend; React and TypeScript frontend | Lockfile installs, TypeScript, production builds and actual MySQL Docker startup. | PASS |
| Complete Docker stack, SMTP catcher and storage; two API replicas, one gateway and a worker | Fresh-clone Docker startup and service health on Ubuntu x86-64. Live gateway, worker and Mailpit checks on ARM64. | PASS for tested checks |
| Liveness and readiness through the load balancer | Gateway probes returned two distinct API IDs and ready status with MySQL and Redis available. | PASS |
| Environment configuration with AWS SDK support | One AWS SDK v3 service; actual MinIO and unit tests for AWS endpoint and temporary credential chain. | PASS locally. Live AWS blocked. |
| Demo seed for two organisations with staff, patients, rules and referrals | Fresh migration and normal seed; role and tenant tests. | PASS |
| 200,000 referrals in under ten minutes | Ubuntu x86-64 at `52d76bb` took 212.159 seconds wall-clock. The earlier ARM64 run took 282 seconds. | PASS on both tested hosts |
| README setup, seed, large-data commands, all demo logins, key instructions, OpenAPI, tests and Notes | README and linked operation/workflow docs inspected; clone run followed documented startup order. | PASS |
| Synthetic PDF variations | Only the supplied three PDFs are checked in. Parser variants are tested; two additional in-memory synthetic PDF variants passed against the cloned build. | PARTIAL for committed additional PDF fixtures |
| Exact clean evaluator platform | Fresh public clone, Docker-only startup, migrations and seeds on Ubuntu 24.04.5 x86-64, Docker Engine 27.5.1 and Compose 2.40.3. | PASS for setup and seed |
| GitHub repository, evaluator access and submission by invitation deadline | The earlier ARM64 run cloned with local access and observed HTTP 401 on an unauthenticated upload-pack request. The later Ubuntu run cloned the public repository. | Public clone PASS in Ubuntu run. Submission by invitation deadline NOT VERIFIED |

## AWS S3 external prerequisites

Use an approved private general-purpose **test bucket**, with Block Public Access and an existing role or authorized AWS profile. Use a disposable database and the same application image for API replicas and worker. Set `STORAGE_PROVIDER=s3`, `AWS_REGION=<bucket-region>` and `S3_BUCKET=<dedicated-test-bucket>` on each workload. The application accepts `S3_REGION` as a fallback. Leave MinIO-specific `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` unset. The application selects the AWS regional endpoint, ignores configured endpoint overrides in S3 mode, and checks the bucket using HeadBucket. Provision the bucket before starting. The unchanged local Compose file pins MinIO mode, so configure the production workloads separately.

Attach `s3:ListBucket` to the bucket ARN for the readiness-at-startup check. Grant `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` to the test object prefixes in that bucket. The application creates fixed keys under `organisations/<id>/referrals/` and CSV keys under `organisations/<id>/exports/`. An independent SDK deletion smoke can use `heron-verification/<uuid>.pdf`; configure permissions for that prefix only if running that smoke. Use the dedicated bucket for the app workflow to retain its existing key format. Add applicable KMS permissions if the bucket uses a customer-managed key. Configure credentials through the default provider chain and keep value-bearing credentials out of logs. [AWS credential resolution](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/setting-credentials-node.html), [HeadBucket permissions](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadBucket.html)

After the user supplies the approved bucket, profile or role, and region, verify identity with `aws sts get-caller-identity >/dev/null` and bucket access with `aws s3api head-bucket --bucket "$S3_BUCKET" --region "$AWS_REGION"`. Start the AWS-configured workloads, upload a synthetic PDF through the Coordinator API, verify the newly generated test object with `head-object`, wait for extraction, compare authenticated download bytes, and delete only the dedicated test object through the storage service. There were no AWS storage settings in the process environment, and the locally available profile configuration did not establish a dedicated test bucket or authorized workload identity. No live AWS requests were made.

## Earlier ARM64 security and hardening

- Reviewed salted scrypt passwords, HS256 JWT validation, Redis sessions and revision/revocation checks, staff roles and tenant filters, hashed partner keys and shared rate limiting. Unit, browser and live tests exercised forbidden roles, stale credentials and foreign-tenant access.
- Reviewed PDF type, signature and size validation, private object storage and authenticated download with cache-control and nosniff. The object, audit and queue paths avoid exposing raw credentials in tested error paths. Kysely binds filter values and the API enumerates sort fields.
- Origin is shared by the web app and gateway; no permissive CORS middleware was found. Local HTTP and Mailpit are evaluator services. The local gateway does not provide production HTTPS, HSTS, CSP or staff login throttling. These are production hardening items. The partner request limiter was verified live.
- Checked 226 tracked paths and scanned 293 unique reachable file blobs for common AWS access key, private-key and GitHub token signatures with no matches. The supplied PDFs match the original synthetic fixtures byte for byte. The audited revision tracked no sensitive-key files, local environment files, reports, dependencies or build output. This was a targeted review, with dependency advisories and an exhaustive privacy review outside its coverage.
- No application changes were made. The temporary verifier required a Mailpit port correction, explicit confirmation of staff deactivation, and an exact date modal submit selector. These changes were confined to the disposable harness. The initial failed assertions and retries are accounted for in the execution results.

## Outstanding verification

- Live AWS S3 remains untested. The MinIO results above come from the earlier ARM64 run.
- Submission by the invitation deadline remains unverified.

## Earlier ARM64 command record and reproduction

On a fresh verifier, clone the repository, check out the target revision, and run the README commands below from that clone. Use a new project name or host. On a shared local verifier, choose unused published ports with the documented variables. Fill the new `.env` from the template with local-only generated credentials.

```sh
git clone https://github.com/ShyamThakor/heron-referrals.git
cd heron-referrals
git checkout --detach a25b6aa8cc984918fe33edbcbe445139fbe572dc
git rev-parse HEAD
docker version
docker compose version
cp .env.example .env
# Replace credential placeholders in the new file with generated local values.
docker compose config --quiet
docker compose build
docker compose up -d --wait mysql redis minio
docker compose run --rm api1 npm run db:migrate
docker compose run --rm api1 npm run db:seed:demo
docker compose up -d --wait
docker compose ps
docker compose exec -T nginx wget -qO- http://localhost/nginx-health
docker compose exec -T nginx wget -qO- http://localhost/api/health/live
docker compose exec -T nginx wget -qO- http://localhost/api/health/ready
docker compose run --rm api1 npm run db:migrate:status
docker compose run --rm api1 npm run db:seed:large -- --count 200000
```

The run inserted an extra empty-database guard probe, `docker compose run --rm --no-deps -T api1 node dist/index.js`, before the migration command and recorded its expected failure. The timed seed ran on fresh clone volumes with the disposable general worker stopped during insertion. It was restarted for the persistence check. The report/CSV and notification verification used a second project with its own fresh volumes.

On a host used for development tests, the executed commands were:

```sh
npm --prefix backend ci --no-audit --no-fund
npm --prefix frontend ci --no-audit --no-fund
npm --prefix backend test
npm --prefix frontend test
npm --prefix frontend run build
backend/node_modules/.bin/tsc --noEmit -p backend/tsconfig.json
frontend/node_modules/.bin/tsc --noEmit -p frontend/tsconfig.json
```

The opt-in tests use `docker compose run --rm --no-deps -T` and `node --test`. Set the corresponding variables on the runner and mount the synthetic sample or TLS fixture read-only when needed. The application endpoint variables are resolved inside the disposable Docker network.

| Compiled test | Runtime configuration |
| --- | --- |
| `dist-test/tests/storage/minio.live.test.js` | `HERON_MINIO_TEST_PDF`, points to the mounted synthetic `samples/sample-1.pdf` fixture |
| `dist-test/tests/partner/live.test.js` | `HERON_PARTNER_TEST_URL`, `HERON_PARTNER_TEST_REPLICA`, `HERON_PARTNER_TEST_PDF` |
| `dist-test/tests/live/replicas.test.js` | `HERON_LIVE_GW`, `HERON_LIVE_WRITER`, `HERON_LIVE_PEER`. The pruned runtime runner needs the JS Socket.IO client dev dependency and its dependencies mounted read-only, or a test image with those dependencies. |
| `dist-test/tests/notifications/live.test.js` | `HERON_NOTIFICATION_TEST_URL`, `HERON_NOTIFICATION_TEST_REPLICA`, `HERON_NOTIFICATION_TEST_MAILPIT`, `HERON_NOTIFICATION_TEST_TLS_KEY` and `HERON_NOTIFICATION_TEST_TLS_CERT` paths, `NODE_EXTRA_CA_CERTS` pointing to the ephemeral certificate. Use a synthetic TLS receiver and configure both API replicas and the test runner to resolve its certificate name. Let only the test-owned worker service the test queue. |
| `dist-test/tests/reporting/live.test.js` | `HERON_REPORT_TEST_URL`, `HERON_REPORT_TEST_PEER`. Use separate demo-seeded data and the normal worker. The test inserts its own 200,000-row fixture. |

Run live fixture tests in a disposable environment. Detailed logs, runner scripts, screenshots, and traces are retained privately and are not included in the repository. Both disposable projects were stopped with their volumes intact.
