# Original Heron Referrals product brief

This document preserves the original requirements. See the [README](../README.md) and [workflow reference](workflows-and-api.md) for the current implementation and setup.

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
