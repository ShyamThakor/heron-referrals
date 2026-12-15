# Heron Referrals end-to-end browser testing

## Final status

**PARTIAL for exhaustive coverage.** All **11 final Chromium workflow runs passed** (six reused scripts and five new cases). Core Coordinator, Clinician, Admin, cross-role and tenant-security flows were verified in the browser. No critical workflow is blocked. The coverage limits below distinguish workflows not exercised in this run from the final passes.

## Environment and scope

Application revision tested was `10957378e5c5167d79c19cf2a4bed4f2e6906bb8` (`1095737`). Browser testing ran on macOS ARM64 with Docker Desktop. Verification on Ubuntu 24.04 x86-64 with Docker Engine 27 and Compose v2 is pending. Application source and Compose configuration match the previously built verification images. The local development project was already healthy, so the run used a separate Docker project with fresh volumes, a fresh local environment, all 22 migrations and the normal demo seed. The existing projects and volumes were left alone.

| Item | Environment |
| --- | --- |
| Browser | Chromium 160.0.8195.19 through Playwright 1.66.0 |
| Browser host | macOS ARM64, Node.js v24.19.0. Browser viewports included 1440px desktop, 1360px desktop, and 390px mobile. |
| Application | Docker Desktop Linux ARM64, Engine 29.6.2, Compose v5.3.1. |
| Accounts | Seeded Brook Coordinator, Brook Clinician, Brook and Vale Admins, and additional synthetic staff and fixture accounts scoped to the E2E project. No credential values are included in this report. |
| Inputs | Supplied synthetic text PDFs and generated synthetic test data, including intentionally invalid PDF, referral ID, UTC offset, URL, and access scenarios. |

## Executed browser coverage

| Area | UI actions exercised | Persisted or server evidence |
| --- | --- | --- |
| Sessions and navigation | Signed in and out separately as Coordinator, Clinician and Admin. Opened protected URLs, reloaded a detail route, used the referral list link and exercised role-specific navigation and mobile access. | Protected guest API returned 401, and previously issued staff tokens returned 401 after browser sign-out. Live role, tenant and route checks returned the expected denial statuses. |
| Coordinator intake | Clicked **New referral**. Selected and drag-dropped PDFs. Tried non-PDF, oversized and spoofed files. Used **Preview PDF**, **Download PDF**, **Save review**, **Create a new patient**, **Create and link patient**, **Confirm selected patient**, **Submit for triage** and **Resubmit for triage**. | Download bytes matched the source. Worker extraction and failure states appeared. The API confirmed corrected patient data, MRN and normalized name+DOB matching, the linked patient, submitted states and both submission rounds. |
| List, filters and recovery | Opened/closed the Filters drawer, entered an invalid clinician ID, changed dates, cleared filters, changed sort and direction, selected page size, and moved **Next** then **Previous**. Tested no results for Coordinator and Clinician. Delayed a list request, returned a synthetic 503 via Playwright, then used **Try again**. | Referrals and the selected row survived navigation and reload. Cursor page contents changed and returned correctly. The actual server served the retry. The forced 503 tested UI recovery and was confined to the browser request interception. |
| Appointment booking | Used **Find referral** with an invalid ID and a valid ID. Opened booking, tried an invalid UTC offset, exercised **Cancel**, saved, reloaded, and rebooked on mobile. | The API confirmed that cancel and validation did not persist an appointment. Successful booking persisted the exact UTC appointment, late marker and fixed deadline. Rebooking retained the first-booking audit event. |
| Clinician workflow | Used separate synthetic referrals for **Accept**, **Reject**, and **Put on hold**, including required reason fields and confirmation. Opened private notes, saved and edited one, and checked it after refresh. Returned to a previously triaged referral, opened **Mark Seen**, checked required appointment reference, and saved attendance. | API verified decision states, audit and notes, reference, eligibility, stale writes, and concurrent duplicate-decision prevention. Staff without permission received denial responses. |
| Cross-role workflow | Coordinator uploaded and corrected a real PDF, linked a patient and submitted it, then signed out. Clinician signed in separately, opened the eligible referral, saved a private note and accepted. Coordinator signed in again, found it and booked. Clinician recorded attendance. | API reads confirmed the patient, Received-to-triage transitions, exact appointment and final Seen state with reference. Coordinator could neither read private notes nor write decisions. Another organisation got 404 on the same referral. |
| Admin clinical workflow | Exercised assigned Admin accept/reject/hold; opened, created, edited and reopened private notes; used named and group **Reassign**; opened history; checked both old and new reviewer views. | API and browser observed assignment changes, protection against invalid/stale writes, removal of the former reviewer’s access and visibility to the replacement. Mailpit received the reassignment notification. |
| Admin operations | Used staff **Add user** and **Edit**, confirmed deactivation, saved and restored organisation settings on mobile, added and edited a rule, checked a required name, and used rule **Move up**, **Activate**, **Deactivate** and confirmed **Delete** on a test-created rule. Opened audit history, applied report dates, switched all three report tabs, requested **Export CSV** and clicked **Download CSV**. | Server created and deactivated the staff fixture. API verified stored rule order, active state and removal. Live export returned 202 and generated the downloadable CSV. The mobile Admin navigation harness covered ten routes without console or page errors. |
| Partner keys | Created a read-only key, observed the one-time secret control, used **Hide secret**, cancelled a revoke confirmation, then confirmed revoke. Opened key history in the reused Admin workflow. | The key could list its tenant's data, received 403 on the write operation, and received 401 after revocation. Invalid and unauthenticated key/staff requests were rejected server-side. |
| Webhooks | Used **Add webhook**, submitted a local-IP destination to verify validation, and cancelled the form. In the controlled fixture, created and edited a webhook, hid its one-time secret, rotated it, deactivated/reactivated it, and opened and refreshed delivery history. | The API rejected the local-IP destination with 400. API reads verified event changes and active state. The actual worker integration verified signed TLS delivery, retries, tenant isolation and SMTP failure classification using only fixture services. |

## Existing and new tests

The six reused Chromium workflows were `phase5-intake`, `phase3-clinician`, `phase4-admin`, `phase5-booking`, `phase5-smoke`, and `admin-operations-final`. They were copied unmodified except for host ports and evidence destinations. All six passed. Historical standalone design/prototype scripts outside that set are not part of the current functional suite.

The five new Playwright cases ran from the working tree. The working-tree suite at `frontend/e2e/workflows.test.mjs` adds cross-role continuity, explicit logout revocation, negative and empty filters, cursor flow, loading/error recovery, actual partner-key authorization, Admin rule ordering and lifecycle, and webhook validation. All four normal new tests passed. The fifth passed with the DNS fixture and normal delivery worker stopped. The gated case was executed separately and was not counted as a pass until it ran.

With the working-tree suite available, start an isolated, demo-seeded instance from the README, install/use Playwright and Chromium in a test-tool directory, set `HERON_E2E_BASE_URL` to the loopback gateway and `HERON_E2E_ARTIFACTS` to a private evidence directory. Supply `HERON_E2E_DEMO_PASSWORD` from the synthetic seed and set `HERON_E2E_PLAYWRIGHT_PACKAGE` if using a separate tooling installation. Then run the suite.

```sh
node --test frontend/e2e/workflows.test.mjs
```

For the positive webhook UI case, provide the controlled `heron-receiver.test` DNS mapping on both disposable API containers, stop their regular worker, and run `HERON_E2E_WEBHOOK_FIXTURE=1 node --test --test-name-pattern='Admin creates, edits, rotates' frontend/e2e/workflows.test.mjs`. The TLS integration runner routes its outbound webhook requests to a loopback receiver. It does not call a production webhook endpoint.

## Regression verification

| Suite | Final result |
| --- | --- |
| Existing backend test command | 240 total. 234 passed, 0 failed, 6 opt-in skips in the default invocation. |
| Existing frontend test command | 31 passed, 0 failed, 0 skipped. |
| TypeScript and frontend production build | Backend production and test type checks passed, frontend type check passed, and Vite production build passed. Existing entry chunk size warning remained. |
| Real backend integrations | Partner permissions and cross-replica Socket.IO passed independently, one test each. The webhook/Mailpit and SMTP classification suite passed both cases. Final explicit integration total was 4 passed, 0 failed, 0 skipped. |

## Failures investigated and fixes

No application defect was confirmed in the executed workflows. The first version of the supplemental harness exposed defects in its own assumptions. The fixture path needed URL decoding for the repository name with spaces. The partner API collection is named `items`. The frontend intentionally replaces a 503 response body with a generic error. The clinician drawer’s combobox needed its accessible name queried as a role rather than an exact text-label match. Each correction retains the substantive assertions and the corrected four-case run passed. Initial failing logs were retained. No application code or existing test assertions were changed.

## Evidence and remaining limits

Detailed screenshots, Playwright traces, and logs are retained privately and are not included in the repository.

The available browser was Chromium only. Live AWS storage, external production mail/webhook providers and cross-browser coverage were outside this local run. Exhaustive permutations of every filter, reporting range and optional admin edit were outside the planned suite. The two default-skipped suites not explicitly rerun were the standalone MinIO delete round-trip and the 200,000-row reports/CSV stress integration. Application PDF upload, worker extraction, authenticated download, and the normal asynchronous CSV export were exercised in this pass. Additional minor areas left unverified include every sort/date/filter combination, numeric report pagination across a large dataset, and optional key expiry permutations.

The Docker test project was stopped with volumes preserved. Only the new E2E source and this report are repository changes from this pass. No code fix was required, and nothing was staged, committed or pushed.
