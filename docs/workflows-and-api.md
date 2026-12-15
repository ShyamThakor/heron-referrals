# Workflow and API reference

Run the [local setup](../README.md#quick-start) first. Paths below use the Nginx gateway. Staff requests use a bearer token from staff sign-in. The [OpenAPI description](http://localhost:8080/api/v1/openapi.json) describes the Partner API. Staff routes are summarized here.

## Staff authentication and permissions

Send email and password as JSON to `POST /api/auth/login`.

```sh
export HERON_API=http://localhost:8080/api

curl -sS --fail-with-body "$HERON_API/auth/login" \
  -H 'Content-Type: application/json' \
  --data '{"email":"YOUR_EMAIL","password":"YOUR_PASSWORD"}'
```

Use the returned `accessToken` as `Authorization: Bearer ...`. `GET /api/auth/me` returns current staff identity. `POST /api/auth/logout` revokes the Redis session. Disabled accounts and obsolete session revisions fail authentication. Role and organisation checks run on the server. Review the [role summary](../README.md#roles-and-screens) before choosing a demo account.

The server resolves the organisation from the account whose stored password matches. Email addresses can be shared across organisations. If exactly one candidate matches, the server uses that account's organisation, role, and timezone. If the same credentials match multiple accounts, or the address has more than four candidate accounts, login returns the same HTTP 401 as an invalid password. Ask an Admin to assign a distinct sign-in email for an ambiguous account. Any legacy organisation ID in the login request is ignored.

## PDF upload and private storage

- **Endpoint**: `POST /api/referrals/upload` (`multipart/form-data` with required field `file`).
- **Authorization**: Authenticated `coordinator` or `admin` users only (`clinician` returns `403`). Organisation scope is always taken from the authenticated user's session.
- **Validation**:
  - PDF files only (`Content-Type: application/pdf` and `%PDF-` file signature).
  - Maximum file size: 10 MiB (10,485,760 bytes).
  - Original filename is sanitized and stored as metadata; objects are stored under `organisations/<organisationId>/referrals/<uuid>.pdf`.
- Both MinIO and AWS S3 serve objects through the authenticated application route. See [object storage configuration](../README.md#object-storage).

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

## Staff referral workflow

- `PATCH /api/referrals/:id` and `POST /api/referrals/:id/patient` require the `expectedVersion` returned by referral detail. Reload on HTTP 409. Patient linking is allowed in Received. Referral field edits are allowed in Received and On Hold.
- `POST /api/referrals/:id/triage` requires `submissionRound` alongside `decision` and any comment. Read the round from `GET /api/triage/waiting` or referral detail. An outdated round returns HTTP 409.
- `GET /api/referrals/:id/submission-rounds` returns the authorized round and decision history. New submissions have immutable rule snapshots. Earlier rounds expose the information preserved in the referral, decisions and audit history. `hasRuleSnapshot` identifies rounds with a complete rule snapshot.
- Coordinators and Admins can call `POST /api/referrals/:id/documents/:documentId/retry` for a failed extraction. It returns HTTP 202 and the worker dispatches the durable request during recovery.
- Clinicians can open referrals currently waiting for their decision and referrals they previously triaged. Private notes require Clinician or Admin access to the referral and use GET or POST at `/api/referrals/:id/triage-notes`.

`POST /api/referrals/:id/submit` and Admin-only `POST /api/referrals/:id/reassign` require the current `expectedVersion` and `expectedSubmissionRound` from referral detail. Use round `0` for the first submission. Older requests receive HTTP 409 when their version or round has changed. Submissions requiring acceptance need enough active eligible voters after excluding the submitter.

Confirm urgency and specialty by explicitly sending both values in a referral PATCH. Extraction can prefill them as suggestions. Linking a patient does not confirm them. An optional referring practice participates in rules after it is explicitly saved. Drafts and on-hold referrals created before the confirmation migration require review before their next submission. Existing decisions and submitted rounds are preserved.

## Organisation settings, triage rules, and booking

Open the nginx entry point and sign in with your email and password. Admins can open Organisation settings. Coordinators and Admins can open Booking by referral ID or follow a referral from Overdue referrals. Appointment entry uses an explicit UTC offset so the chosen time does not depend on the browser timezone. The booking API accepts the appointment start and referral version. The screen displays an existing external referral reference. The public Partner API attendance operation records the appointment reference.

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

During the coordinated cutover, apply the schema migration and backfill before starting updated APIs or workers. The backfill calculates deadlines from receipt using the settings available at cutover for existing urgent referrals that were confirmed or previously submitted. Historical settings from before the first stored deadline are unavailable. Follow the [migration operations guide](operations.md) for a populated database.

## Referral listing

After signing in, open **Referrals** to filter and sort the list. Next and Previous move through cursor pages. Applying filters or changing the sort returns to page one. Admins and Coordinators can filter by clinician UUID and choose pending work or previous decisions. Calendar-date filters use the saved timezone from `GET /api/organisation-settings/timezone`, available to all signed-in staff. The endpoint returns `{"timezone":"Europe/London"}` for a configured timezone or HTTP 503 when the configuration is unavailable. Date filters become available after the timezone loads. **Received through** includes the entire selected day.

### Referral listing API

`GET /api/referrals` uses staff Bearer authentication. Admins and Coordinators see their organisation's referrals. Clinicians see referrals they are currently eligible to triage and referrals where they have already recorded a decision.

Combine `status`, `specialty`, `urgency`, `receivedFrom`, and `receivedTo` as needed. Receipt bounds are timestamps with explicit UTC offsets, from inclusive and to exclusive. Use `clinicianId` with `clinicianScope=current` (the default) for eligible staff who have yet to vote in the current round. Use `clinicianScope=participated` for staff who voted in any round. Empty filters are ignored, and invalid, duplicate or unknown parameters return HTTP 400.

The default sort is `receivedAt` descending. `sort` accepts `receivedAt` or `updatedAt`, with `direction=asc` or `direction=desc`. The page size defaults to 25 and can be set with `limit` from 1 through 100. Pass the returned `nextCursor` as `cursor` on the next request, with the same filters and sort. Discard the cursor when those change. A stale or invalid cursor returns HTTP 400 with code `INVALID_CURSOR`. The response contains `referrals` and `nextCursor`. Each row is limited to listing fields, patient name when linked, and deadline and booking information.

## Partner API

Fetch the [OpenAPI JSON](http://localhost:8080/api/v1/openapi.json) from the local Nginx gateway. A deployment exposes the spec at `/api/v1/openapi.json` on its own host. The four partner operations are:

| Method and path | Permission | Success |
| --- | --- | --- |
| `GET /api/v1/referrals` | Read-only or read-write | 200, `{ items, nextCursor }` |
| `GET /api/v1/referrals/{id}` | Read-only or read-write | 200, `{ referral }` |
| `POST /api/v1/referrals` | Read-write | 201, `{ referral }` |
| `POST /api/v1/referrals/{id}/seen` | Read-write | 200, `{ referral }` |

An Admin can get a key for either demo organisation by signing in to that organisation and using the resulting access token as `ADMIN_ACCESS_TOKEN`. Set `HERON_API` to the gateway's API base, for example `http://localhost:8080/api`.

```bash
curl -sS --fail-with-body "$HERON_API/partner-api-keys" \
  -H "Authorization: Bearer $ADMIN_ACCESS_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"scope":"read-write"}'
```

Copy `key.secret` from the 201 response to a secure credential store and keep `key.id` for revocation. The response is the only time Heron returns the secret. Use `read-only` for consumers that only need to read referrals. Optionally include `expiresAt` as a future ISO timestamp with an explicit UTC offset. Without it the key stays active until revoked. A same-organisation Admin can revoke it with `DELETE /api/partner-api-keys/{id}` and their staff bearer token. Revocation returns 204.

Send the partner secret as `X-API-Key` over HTTPS in production. The following requests show filtered listing, PDF creation and recording attendance. `REFERRAL_ID` must identify a booked referral from the same organisation to record attendance.

```bash
curl -sS "$HERON_API/v1/referrals?state=booked&changedSince=2026-01-01T00:00:00Z&limit=25" \
  -H "X-API-Key: $PARTNER_API_KEY"
curl -sS "$HERON_API/v1/referrals" -H "X-API-Key: $PARTNER_API_KEY" \
  -F 'file=@samples/sample-1.pdf;type=application/pdf' -F 'externalReference=letter-428'
curl -sS "$HERON_API/v1/referrals/$REFERRAL_ID/seen" -H "X-API-Key: $PARTNER_API_KEY" \
  -H 'Content-Type: application/json' --data '{"appointmentReference":"appointment-28"}'
```

Lists sort by `updatedAt` then ID, both ascending. `changedSince` is inclusive. Repeat the filters and pass the returned `nextCursor` to fetch another page, or stop when it is null. The page size defaults to 25 and accepts 1–100. The listing is live. If a referral changes while you page through results, it can reappear with a newer timestamp. Each key can make 60 authenticated requests per 60-second window across all replicas. HTTP 429 includes `Retry-After` in seconds. Missing, invalid, expired and revoked keys all return HTTP 401 with `{"error":"Invalid or missing API key"}`. The PDF limit is 10 MiB. Staff administer keys with their normal sessions. Partner-key actions are attributed to the key ID in referral audit history.

## Email notifications and webhooks

The overdue worker picks up qualifying referrals that are already overdue when it starts.

### Email notifications

- Eligible active triage reviewers receive an email when a referral needs their vote, including eligible Admins when a rule assigns them. Reassignment alerts newly eligible reviewers. The submitter and reviewers who already voted in that round are excluded.
- The active Coordinator who submitted a referral receives an email when it is placed on hold or rejected, including automatic rejection.
- Active Admins in the referral's organisation receive one alert when an urgent referral passes its deadline unbooked. A late booking also records the alert if it happens before the overdue sweep.

Messages contain the referral ID, a plain-text and HTML explanation, and a prompt to sign in. Compose sends mail to Mailpit by default, whose inbox is at `http://localhost:8025`. Set `SMTP_HOST`, `SMTP_PORT`, and `SMTP_FROM` for another relay. Port 465 typically uses `SMTP_SECURE=true`; a STARTTLS relay can use `SMTP_REQUIRE_TLS=true`. Configuring both `SMTP_USER` and `SMTP_PASSWORD` requires TLS. Set these variables on the worker.

### Webhook administration

Requests use the organisation Admin's staff bearer token. A new subscription starts active. Each organisation can configure up to 20 subscriptions, including inactive ones.

| Method and gateway path | Operation |
| --- | --- |
| `GET /api/webhooks` | List the organisation's subscriptions |
| `POST /api/webhooks` | Register an HTTPS destination and its events. Returns the signing secret once. |
| `PATCH /api/webhooks/{id}` | Update `url`, `events`, or `active`. Set `active: false` to deactivate. |
| `POST /api/webhooks/{id}/rotate-secret` | Replace the signing secret and return it once. |
| `GET /api/webhooks/{id}/deliveries` | View up to 100 recent delivery results, newest first. |

Register a destination by sending `{"url":"https://hooks.example.org/heron","events":["referral.status_changed","referral.triaged","referral.booked"]}` to the create endpoint. Return HTTP 2xx to acknowledge processing. Phase 8 publishes these events:

- `referral.status_changed` when a referral enters its initial state or transitions to a different state, including partner attendance.
- `referral.triaged` when the final acceptance completes triage.
- `referral.booked` when a referral is booked or rebooked. Rebooking emits this event without a status-change event.

A request body looks like this. `appointmentAt` is present on booking updates.

```json
{
  "id": "da89a2ff020ea0313a85d35326e6f2969ef08b205cd6a32b9ab4b4880f0442740",
  "type": "referral.booked",
  "createdAt": "2026-12-15T12:00:00.000Z",
  "version": 1,
  "data": {
    "referralId": "61262663-0000-4000-8000-000000000002",
    "previousStatus": "triaged",
    "status": "booked",
    "referralVersion": 6,
    "appointmentAt": "2026-12-16T10:00:00.000Z"
  }
}
```

Configure a shared `WEBHOOK_ENCRYPTION_KEY` of at least 32 characters on the APIs and workers to encrypt signing secrets at rest with AES-256-GCM. When unset, Heron derives a separate encryption key from the shared JWT signing secret. Preserve the encryption material when replacing replicas. Rotation returns the new secret and `activatesAt`. The default five-minute delay gives the receiver time to accept both keys. Optionally send `{"delaySeconds":0}` for immediate activation, or choose a delay up to 86,400 seconds. Keep accepting the previous key briefly after activation for requests already in flight.

#### Verify a webhook request

Heron sends Unix seconds in `X-Heron-Timestamp` and `v1=<hex digest>` in `X-Heron-Signature`. Compute HMAC-SHA256 with the issued secret over the timestamp, an ASCII period, and the exact request body bytes. Verify before parsing or altering the body. The timestamp is generated per attempt. The body and event ID remain stable across retries. For example, given a raw Node.js `Buffer` and lowercase request headers:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function verifyHeronWebhook(rawBody, headers, secret) {
  const timestamp = headers['x-heron-timestamp'];
  const signature = headers['x-heron-signature'];
  if (typeof timestamp !== 'string' || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false;
  if (typeof signature !== 'string' || !/^v1=[a-f0-9]{64}$/.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(timestamp + '.').update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(3), 'hex'));
}
```

Persist the event ID with the receiver's business operation and acknowledge duplicate deliveries. A receiver can observe events out of order, so use `referralVersion` when updating an external referral snapshot.

#### Delivery and recovery

The API commits delivery records with the related referral changes. Workers check for due deliveries every second and for newly overdue referrals every five seconds. BullMQ delivery jobs contain only the delivery and organisation IDs. Reserved rows become schedulable again after 60 seconds if Redis handoff is interrupted. A two-minute fenced processing lease lets another worker recover an interrupted attempt. Database delivery records retain attempt count, last attempt time, HTTP status, retry time, and a safe failure code.

Temporary SMTP and network failures retry up to five total attempts, with 15, 30, 60, and 120-second base delays plus up to 25% jitter. Webhooks retry HTTP 408, 425, 429 and 5xx. Other non-2xx responses, redirects, blocked destinations, and oversized responses are permanent failures. Missing recipients and inactive or changed destinations are recorded as skipped. A changed URL or deactivation invalidates queued deliveries for the prior destination. An attempt interrupted after the receiver or SMTP server accepts it may be sent again.

Webhook destinations must use HTTPS on port 443. Workers re-resolve and validate addresses on every attempt and connect only to the validated address while verifying the original TLS identity. Redirects are disabled. Responses are capped at 16 KiB, with separate DNS and connection timeouts and an eight-second HTTP attempt cap. Production should also apply network egress controls appropriate to its infrastructure. [OWASP SSRF prevention guidance](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)

## Live updates and edit conflicts

Staff browsers connect through `/api/socket.io/` using the same staff access token as the HTTP API. This is Socket.IO over WebSocket through Nginx. API replicas use the Socket.IO Redis adapter for cross-replica presence and the existing Redis instance for internal referral invalidations. The WebSocket-only transport keeps each connection on one API replica for its lifetime. [Socket.IO multi-node configuration](https://socket.io/docs/v4/using-multiple-nodes/)

The server derives the organisation from the active staff session. It chooses all room names and checks current referral access for subscriptions and each outgoing update. Opening a referral shows other active staff viewing it across replicas. Closing the detail, signing out, losing access, or disconnecting removes its presence. Staff can open accessible details from the referral list. Coordinators and Admins can use the booking form.

- `referral.updated` carries `{ eventId, referralId, version }`. This is a refresh signal. The browser fetches the current data through the authorized HTTP API.
- `referral.viewers` carries `{ referralId, viewers: [{ userId, name }] }` for an authorized detail currently being watched. The signed-in viewer is excluded.
- `referral.unavailable` removes a detail the client previously had permission to view. `referrals.refresh` asks the browser to refresh the list after access changes.
- The client sends a referral ID or `null` with `referral.watch`. With `referrals.watch-page` it sends up to 100 visible IDs so the server can invalidate a clinician's list when an item becomes inaccessible. These events accept IDs only. The server verifies access and does not accept client-defined room names.

Uploads, changes to referral fields and linked patients, extraction progress, triage and reassignment, booking, and attendance generate refresh signals. Private-note changes signal a refresh only to authorized clinical staff. The events contain no notes, patient data, or document links. Lists retain their filters, sort and page when refreshed. Reconnection restores the active watches and refreshes current HTTP state. Focus and a 30-second refresh also recover missed signals while the page is visible.

The Phase 9 migration extends the existing delivery table. Its live records commit with the referral write and are dispatched by the existing BullMQ notification workers. A retry keeps the event ID. The browser ignores duplicate IDs and versions older than the latest signal it handled. Independent updates can share a version, so distinct event IDs at the same version can trigger a refresh. Socket.IO has no per-browser replay in this deployment. [Socket.IO Redis adapter features](https://socket.io/docs/v4/redis-adapter/)

### Concurrent edits

Referral field edits, patient linking, triage submission, reassignment and booking compare `expectedVersion` inside the mutation transaction. Submission and reassignment also compare the submission round. A stale request returns HTTP 409 with `error`, `code: "REFERRAL_VERSION_CONFLICT"` and `currentVersion`. The current version is returned only after the tenant and role checks. Triage votes remain independent, gated by the active round, eligibility and uniqueness of the vote. Partner attendance remains a locked Booked-to-Seen transition. Extraction only prefills the initial version, leaving later staff edits intact.

When booking data changes while a draft is open, the form shows the current referral alongside the draft and blocks the save. Review the current appointment and choose **Keep draft and use latest version** to reapply the draft to that version. Submitting remains a separate action, and the server still checks that version at save time.

## Reports, CSV exports, and administration

Sign in as an Admin and open **Reports**. Reports group referrals by received month in the organisation's timezone and accept an inclusive local calendar-date range. The default covers the current month through today and the preceding 11 months. The server uses inclusive start and exclusive end timestamps and supports up to 120 calendar months. The report API accepts the existing referral filters and requires both date boundaries when a custom period is supplied.

- **Urgent referrals by received month** counts attendance on or before the stored urgent deadline. The missed count includes late attendance and referrals still unseen after the deadline. Referrals whose deadline has yet to pass are pending. Missing deadlines and historical Seen rows without a recorded attendance time are shown separately.
- **Referrals received by specialty** counts referrals by their current recorded specialty, including an unset category.
- **Time from receipt to first booking** averages elapsed calendar days per specialty over the selected received cohort. The first booking audit timestamp supplies the booking time when available. Historical rows without that audit event use their stored booking timestamp. The booking count is the number of usable intervals.

From **Referrals**, apply the filters and choose **Export CSV**. The export includes the full matching list in the selected order. Open **CSV exports** to check its status and download the file when ready. The requester must still be an Admin to access the private download. Files expire 24 hours after request. A tenant can have up to eight active exports and an Admin up to three. Each export can contain up to one million rows or 256 MiB. A worker streams a consistent MySQL statement snapshot at generation time to a temporary file and uploads it to private object storage before the API offers a download. Temporary files are cleaned up and workers purge expired artifacts.

Export columns are referral ID, received and updated timestamps, current status, urgency, specialty, referring practice, triage time, recorded booking time, appointment time, attendance time, and urgent deadline. CSV timestamps are in UTC. Text fields are quoted and internal quotes are doubled. Values whose leading characters can be interpreted as spreadsheet formulas receive a visible `Text: ` prefix in the export. The database value stays intact. [OWASP CSV injection guidance](https://owasp.org/www-community/attacks/CSV_Injection)

### Admin workspace

- **Organisation settings** edits the separate timezone and urgent business-hour settings.
- **Staff users** creates password-based accounts and edits a user's name, email, timezone, role, and active status. Share initial passwords through a secure channel. Role, email, and activation changes invalidate existing sessions, including across replicas. An Admin cannot deactivate their own account or change their own role.
- **Triage rules** creates and edits matching conditions and outcomes, manages named reviewers, toggles rules, reorders them, and deletes rules through the existing tenant-locked API.
- **Integrations** issues and revokes partner API keys and manages webhook subscriptions and signing-secret rotation. Newly issued secrets appear once. Webhook delivery history uses the existing Admin API.
- **Audit history** looks up changes on a referral, patient, triage rule, API key, organisation, staff user, webhook, or CSV export by record ID.

| Method and gateway path | Admin operation |
| --- | --- |
| `GET /api/reports/referrals` | Return report aggregates for the selected cohort |
| `POST /api/csv-exports` | Queue an export with referral filter and sort query parameters |
| `GET /api/csv-exports` | List the current Admin's 100 most recent exports |
| `GET /api/csv-exports/{id}` and `GET /api/csv-exports/{id}/file` | Check export status or stream its ready artifact |
| `GET /api/users` | List tenant staff with an optional cursor |
| `POST /api/users` and `PATCH /api/users/{id}` | Create or edit tenant staff |
| `GET /api/partner-api-keys` | List key metadata |

See [database migration and rollout](operations.md#database-migration-and-rollout) for deploying the schema.

## Staff audit history

`GET /api/audit-logs?entityType=referral&entityId=REFERRAL_ID&page=1&pageSize=25` returns tenant-scoped audit history for Admins, newest first. Staff and partner write events commit with the business action. Partner activity records the key ID. Use **Audit history** in the Admin workspace for supported record types.

## Staff clinical actions

The [staff clinical OpenAPI description](staff-clinical.openapi.yaml) covers triage decisions, note editing and attendance. Staff authenticate with their bearer session. Referral detail supplies the current version, submission round and per-user action availability.

Decisions require the current `expectedVersion` and `submissionRound`. A reject or hold requires a reason. The service locks the referral, confirms reviewer eligibility and records at most one decision for each reviewer per round.

Private note reads create a view audit event. Clinicians and Admins can edit their own notes on referrals they can access. Edits use the note timestamp returned by the last read. New notes record the active submission round where one exists. Older notes retain an unspecified round.

Clinicians with existing referral access and organisation Admins can mark a Booked referral Seen with an appointment reference. Staff and partner attendance share the same transaction for state, audit and outbound events. The partner endpoint remains API-key authenticated and keeps its existing request contract.

## Admin reassignment

From a waiting referral, **Reassign reviewers** opens the existing assignment and the eligible reviewers for that round. The Admin can choose named staff, all Clinicians or all Admins where enough reviewers can complete triage. Search the referral history under **Submission rounds and workflow events** for the previous and new assignments, actor and timestamp.

`GET /api/referrals/:id/reassignment-options` returns same-organisation active reviewers who have not voted, excluding the submitter, with the remaining acceptance count and current version and round. `POST /api/referrals/:id/reassign` accepts the existing named-user payload or an `eligibleGroup` of `all_clinicians` or `all_admins`. Group assignments leave `eligibleUserIds` empty or omit it. The transaction confirms the referral is still waiting and enough distinct eligible reviewers can finish the round. Existing decisions and the original rule snapshot are retained. Staff who lose a current assignment retain access only where an existing participation rule permits it.
