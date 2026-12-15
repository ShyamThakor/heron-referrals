import { ReferralReassignment } from '../components/ReferralReassignment';
import { ClinicalActions } from '../components/ClinicalActions';
import { ReferralDetailSections } from '../components/ReferralDetailSections';
import { ReferralStatus } from '../components/ReferralStatus';
import { PageHeader } from '../components/PageHeader';
import { FormModal } from '../components/FormModal';
import { useLiveRefresh, useReferralViewers } from '../app/live';
import { useCallback, useRef, useState, type FormEvent } from 'react';
import { ApiError, errorMessage, type Api, type ReferralDetails } from '../app/api';
import { formatDate, formatInstant, label, referralIdPattern } from '../app/format';
import { useFormRequest, useResource } from '../app/resource';
import { Loading, ReadError } from '../components/ReadState';
import { ReferralListPage } from './ReferralListPage';

function ReferralBooking({ api, initial, timezone, reload, readOnly, canAudit, canReadNotes, canReview, openAppointment }: {
  api: Api; initial: ReferralDetails; timezone?: string; reload: () => void;
  readOnly?: boolean; canAudit?: boolean; canReadNotes?: boolean; canReview?: boolean; openAppointment?: boolean;
}) {
  const { patient } = initial;
  const [saved, setSaved] = useState<ReferralDetails['referral'] | null>(null);
  const referral = saved && saved.version > initial.referral.version ? saved : initial.referral;
  const [draft, setDraft] = useState<{ appointment: string; offset: string; version: number } | null>(null);
  const appointment = draft?.appointment ?? referral.appointmentAt?.slice(0, 23) ?? '';
  const offset = draft?.offset ?? '+00:00';
  const [conflictVersion, setConflictVersion] = useState<number>();
  const conflict = Boolean(draft && draft.version < referral.version) || conflictVersion !== undefined;
  const latestLoaded = conflictVersion === undefined || referral.version >= conflictVersion;
  const viewers = useReferralViewers(referral.id);
  function changeDraft(field: 'appointment' | 'offset', value: string) {
    setDraft({ appointment, offset, version: draft?.version ?? referral.version, [field]: value });
  }
  const [saving, setSaving] = useState(false);
  const canBook = referral.status === 'triaged' || referral.status === 'booked';
  const [bookingOpen, setBookingOpen] = useState(Boolean(openAppointment && canBook && !readOnly));
  const bookingButton = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const submitting = useRef(false);
  const [feedback, setFeedback] = useState<{ message: string; failed?: boolean } | null>(null);
  const beginRequest = useFormRequest();
  const action = referral.status === 'booked' ? 'Rebook appointment' : 'Book appointment';

  function closeBooking() {
    dialog.current?.close();
    bookingButton.current?.focus({ preventScroll: true });
    setBookingOpen(false);
  }

  function dismissBooking() {
    if (!submitting.current) closeBooking();
  }

  async function book(event: FormEvent) {
    event.preventDefault();
    if (conflict || submitting.current || !canBook || readOnly) return;
    const utcOffset = offset.trim();
    if (!appointment || !/^[+-](?:0\d|1[0-4]):[0-5]\d$/.test(utcOffset)
      || /^[+-]14:(?!00$)/.test(utcOffset) || !Number.isFinite(Date.parse(appointment + utcOffset))) {
      setFeedback({ message: 'Enter an appointment date and time and a UTC offset such as +00:00 or +05:30.', failed: true });
      return;
    }
    submitting.current = true;
    const signal = beginRequest();
    setSaving(true);
    setFeedback(null);
    try {
      const booked = await api.book(referral.id, { appointmentAt: appointment + utcOffset, expectedVersion: draft?.version ?? referral.version }, signal);
      if (signal.aborted) return;
      setSaved({ ...referral, ...booked });
      setDraft(null);
      reload();
      setFeedback({ message: referral.status === 'booked' ? 'Appointment rebooked.' : 'Appointment booked.' });
      closeBooking();
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 409) {
        setDraft((current) => current ?? { appointment, offset, version: referral.version });
        setConflictVersion(error.currentVersion ?? referral.version + 1);
        reload();
      } else {
        setFeedback({ message: errorMessage(error), failed: true });
      }
    } finally {
      submitting.current = false;
      if (!signal.aborted) setSaving(false);
    }
  }

  return <>
    <div className="booking-grid">
      <section className="panel" aria-labelledby="referral-heading">
        <div className="section-title">
          <h2 id="referral-heading">Referral details</h2>
          {referral.overdue && <span className="badge warning">Overdue</span>}
        </div>
        {canAudit && <div className="admin-actions">
          <a href={`#/audit?type=referral&id=${encodeURIComponent(referral.id)}`}>Referral history</a>
          {patient?.id && <a href={`#/audit?type=patient&id=${encodeURIComponent(patient.id)}`}>Patient history</a>}
        </div>}
        {canAudit && <ReferralReassignment key={referral.id} api={api} referral={initial.referral} refresh={reload} />}
        {canReview && ['received', 'on_hold'].includes(referral.status) &&
          <a className="button secondary" href={`#/referrals/${encodeURIComponent(referral.id)}/review`}>
            {referral.status === 'on_hold' ? 'Review hold' : 'Continue intake'}
          </a>}
        {viewers.length > 0 && <p role="status">Also viewing: {viewers.map(({ name }) => name).join(', ')}</p>}
        <h3 className="detail-label">Patient</h3>
        <dl className="facts">
          <div><dt>Name</dt><dd>{patient?.fullName ?? 'Patient not linked'}</dd></div>
          {patient && <>
            <div><dt>Date of birth</dt><dd>{formatDate(patient.dateOfBirth)}</dd></div>
            <div><dt>Medical record number</dt><dd>{patient.clinicMrn ?? 'Not recorded'}</dd></div>
          </>}
        </dl>
        <h3 className="detail-label">Referral</h3>
        <dl className="facts">
          <div><dt>Referral ID</dt><dd className="identifier">{referral.id}</dd></div>
          {referral.externalReference && <div><dt>External referral reference</dt><dd>{referral.externalReference}</dd></div>}
          <div><dt>Status</dt><dd><ReferralStatus status={referral.status} /></dd></div>
        </dl>
        <h3 className="detail-label">Clinical and scheduling</h3>
        <dl className="facts">
          <div><dt>Urgency</dt><dd>{label(referral.urgency)}{referral.urgency && !referral.urgencyConfirmed ? ' (unconfirmed)' : ''}</dd></div>
          <div><dt>Specialty</dt><dd>{label(referral.specialty)}</dd></div>
          {referral.referringPractice && <div><dt>Referring practice</dt><dd>{referral.referringPractice}</dd></div>}
          {referral.referringDoctor && <div><dt>Referring clinician</dt><dd>{referral.referringDoctor}</dd></div>}
          {referral.letterDate && <div><dt>Letter date</dt><dd>{formatDate(referral.letterDate)}</dd></div>}
          <div><dt>Received</dt><dd>{formatInstant(referral.receivedAt, timezone)}</dd></div>
          {referral.submittedAt && <div><dt>Submitted</dt><dd>{formatInstant(referral.submittedAt, timezone)}</dd></div>}
          <div><dt>Urgent booking deadline</dt><dd>{referral.urgentDeadlineAt ? formatInstant(referral.urgentDeadlineAt, timezone) : 'No deadline'}</dd></div>
        </dl>
      </section>
      <section className="panel" aria-labelledby="appointment-heading">
        <h2 id="appointment-heading">Appointment</h2>
        {(referral.appointmentAt || referral.appointmentReference || referral.seenAt) && (
          <div className="appointment-summary" role="status">
            {referral.appointmentAt && <p><strong>{formatInstant(referral.appointmentAt, timezone)}</strong></p>}
            {referral.appointmentReference && <p>Appointment reference {referral.appointmentReference}</p>}
            {referral.seenAt && <p>Seen {formatInstant(referral.seenAt, timezone)}</p>}
            {referral.urgentDeadlineAt && referral.appointmentAt && <div className="badges">
              <span className={`badge ${referral.appointmentAfterDeadline ? 'warning' : 'positive'}`}>
                {referral.appointmentAfterDeadline ? 'Appointment after deadline' : 'Appointment on time'}
              </span>
              {referral.bookedAt && <span className={`badge ${referral.bookedAfterDeadline ? 'warning' : 'positive'}`}>
                {referral.bookedAfterDeadline ? 'Booked after deadline' : 'Booked on time'}
              </span>}
            </div>}
          </div>
        )}
        {readOnly && !referral.appointmentAt && !referral.appointmentReference && !referral.seenAt && <p className="notice empty-state">No appointment scheduled.</p>}
        {!canBook && !readOnly && <p className="notice">Only triaged or already booked referrals can be scheduled.</p>}
        {feedback && !feedback.failed && <p className="notice success" role="status">{feedback.message}</p>}
        {!readOnly && (canBook || (conflict && draft)) && <div className="appointment-actions">
          <button ref={bookingButton} type="button" aria-haspopup="dialog" onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            setBookingOpen(true);
          }}>{canBook ? action : 'Review appointment draft'}</button>
        </div>}
        {bookingOpen && !readOnly && <FormModal dialog={dialog} title={action} wide saving={saving}
          onDismiss={dismissBooking} onSubmit={book} footer={
            <div className="page-controls">
              <button type="button" className="secondary" disabled={saving} onClick={dismissBooking}>Cancel</button>
              <button type="submit" disabled={saving || conflict || !canBook}>{saving ? 'Saving appointment…' : action}</button>
            </div>
          }>
          {conflict && <div className="notice warning">
            <p role="alert">This referral changed. Review the latest details before saving. Your draft is still here.</p>
            {latestLoaded && referral.appointmentAt && <p>Current appointment <strong>{formatInstant(referral.appointmentAt, timezone)}</strong></p>}
            {!latestLoaded && <button type="button" className="secondary" onClick={reload}>Reload referral</button>}
            {latestLoaded && canBook && <button type="button" className="secondary button-wrap" onClick={() => {
              setConflictVersion(undefined);
              setDraft({ appointment, offset, version: referral.version });
            }}>Keep draft and use latest version</button>}
          </div>}
          {!canBook && <p className="notice">Only triaged or already booked referrals can be scheduled.</p>}
          <label>Appointment start
            <input type="datetime-local" step="0.001" required value={appointment} disabled={saving}
              onChange={(event) => changeDraft('appointment', event.target.value)} />
          </label>
          <label>UTC offset
            <input required value={offset} disabled={saving} onChange={(event) => changeDraft('offset', event.target.value)}
              aria-describedby="offset-help" maxLength={6} placeholder="+00:00" />
          </label>
          <p id="offset-help" className="field-help">Enter the offset in effect at the appointment, including any daylight-saving change. Use +00:00 for UTC.</p>
          {feedback?.failed && <p className="notice error" role="alert">{feedback.message}</p>}
        </FormModal>}
      </section>
    </div>
    {canReadNotes && <ClinicalActions key={initial.referral.id} api={api} referral={initial.referral} refresh={reload} />}
    <ReferralDetailSections api={api} details={initial} timezone={timezone} canReadNotes={Boolean(canReadNotes)} />
  </>;
}

function LoadReferral({ api, id, timezone, readOnly, canAudit, canReadNotes, canReview, openAppointment }: {
  api: Api; id: string; timezone?: string; readOnly?: boolean; canAudit?: boolean; canReadNotes?: boolean; canReview?: boolean; openAppointment?: boolean;
}) {
  const load = useCallback((signal: AbortSignal) => api.getReferral(id, signal), [api, id]);
  const { result, reload, refresh, refreshError } = useResource(load, true);
  useLiveRefresh(refresh, id, reload);
  if (result.type === 'loading') return <Loading>Loading referral…</Loading>;
  if (result.type === 'failed') return <ReadError message={result.message} retry={reload} />;
  return <>
    {refreshError && <ReadError message={refreshError} retry={refresh} />}
    <ReferralBooking api={api} initial={result.value} timezone={timezone} reload={refresh}
      readOnly={readOnly} canAudit={canAudit} canReadNotes={canReadNotes} canReview={canReview} openAppointment={openAppointment} />
  </>;
}

export function BookingPage({ api, id, timezone, readOnly, canAudit, canReadNotes, canReview, openAppointment }: {
  api: Api; id?: string; timezone?: string; readOnly?: boolean; canAudit?: boolean; canReadNotes?: boolean; canReview?: boolean; openAppointment?: boolean;
}) {
  const [search, setSearch] = useState('');
  const [searchError, setSearchError] = useState(false);
  function findReferral(event: FormEvent) {
    event.preventDefault();
    const value = search.trim();
    if (!referralIdPattern.test(value)) {
      setSearchError(true);
      return;
    }
    window.location.hash = `/booking/${value}`;
  }
  if (!id) return <ReferralListPage api={api} role={canAudit ? 'admin' : 'coordinator'}
    bookingSearch={<form className="form-stack booking-search" onSubmit={findReferral}>
      <label>Referral ID
        <input type="search" value={search} onChange={(event) => { setSearch(event.target.value); setSearchError(false); }}
          required spellCheck={false} aria-invalid={searchError || undefined}
          aria-describedby={searchError ? 'referral-id-error' : undefined} />
      </label>
      <button>Find referral</button>
      {searchError && <p id="referral-id-error" className="notice error" role="alert">Enter a valid referral ID.</p>}
    </form>} />;

  return <>
    <PageHeader title={readOnly ? 'Referral details' : 'Referral Booking'} description={readOnly ? undefined : 'Manage appointments for accepted referrals.'}>
      {id && !readOnly && <a className="button secondary" href="#/booking">Find another referral</a>}
    </PageHeader>
    <LoadReferral api={api} id={id} timezone={timezone} readOnly={readOnly} canAudit={canAudit} canReadNotes={canReadNotes} canReview={canReview}
      openAppointment={openAppointment} key={id} />
  </>;
}
