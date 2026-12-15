import { useCallback, useState, type FormEvent } from 'react';
import { ApiError, errorMessage, type Api, type ReferralDetails } from '../app/api';
import { formatInstant, label, referralIdPattern } from '../app/format';
import { useFormRequest, useResource } from '../app/resource';
import { Loading, ReadError } from '../components/ReadState';

function FindReferral() {
  const [id, setId] = useState('');
  const [error, setError] = useState(false);
  function open(event: FormEvent) {
    event.preventDefault();
    const value = id.trim();
    if (!referralIdPattern.test(value)) {
      setError(true);
      return;
    }
    window.location.hash = `/booking/${value}`;
  }
  return (
    <form className="panel form-stack narrow" onSubmit={open}>
      <label>Referral ID<input value={id} onChange={(event) => { setId(event.target.value); setError(false); }} required spellCheck={false} /></label>
      {error && <p className="notice error" role="alert">Enter a valid referral ID.</p>}
      <button>Find referral</button>
    </form>
  );
}

function ReferralBooking({ api, initial, timezone, reload }: {
  api: Api; initial: ReferralDetails; timezone: string; reload: () => void;
}) {
  const { patient } = initial;
  const [referral, setReferral] = useState(initial.referral);
  const [appointment, setAppointment] = useState(initial.referral.appointmentAt?.slice(0, 23) ?? '');
  const [offset, setOffset] = useState('+00:00');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ message: string; failed?: boolean; conflict?: boolean } | null>(null);
  const beginRequest = useFormRequest();
  const canBook = referral.status === 'triaged' || referral.status === 'booked';
  const action = referral.status === 'booked' ? 'Rebook appointment' : 'Book appointment';

  async function book(event: FormEvent) {
    event.preventDefault();
    const utcOffset = offset.trim();
    if (!appointment || !/^[+-](?:0\d|1[0-4]):[0-5]\d$/.test(utcOffset)
      || /^[+-]14:(?!00$)/.test(utcOffset) || !Number.isFinite(Date.parse(appointment + utcOffset))) {
      setFeedback({ message: 'Enter an appointment date and time and a UTC offset such as +00:00 or +05:30.', failed: true });
      return;
    }
    const signal = beginRequest();
    setSaving(true);
    setFeedback(null);
    try {
      const booked = await api.book(referral.id, { appointmentAt: appointment + utcOffset, expectedVersion: referral.version }, signal);
      if (signal.aborted) return;
      setReferral({ ...referral, ...booked });
      setFeedback({ message: referral.status === 'booked' ? 'Appointment rebooked.' : 'Appointment booked.' });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 409) {
        setFeedback({ message: 'This referral changed. Reload it to review the latest appointment and status before submitting again.',
          failed: true, conflict: true });
      } else {
        setFeedback({ message: errorMessage(error), failed: true });
      }
    } finally {
      if (!signal.aborted) setSaving(false);
    }
  }

  return (
    <div className="booking-grid">
      <section className="panel" aria-labelledby="referral-heading">
        <div className="section-title">
          <h2 id="referral-heading">Referral details</h2>
          {referral.overdue && <span className="badge warning">Overdue</span>}
        </div>
        <dl className="facts">
          <div><dt>Patient</dt><dd>{patient?.fullName ?? 'No patient linked'}</dd></div>
          {patient && <>
            <div><dt>Date of birth</dt><dd>{patient.dateOfBirth ?? 'Not recorded'}</dd></div>
            <div><dt>Medical record number</dt><dd>{patient.clinicMrn ?? 'Not recorded'}</dd></div>
          </>}
          <div><dt>Referral ID</dt><dd className="identifier">{referral.id}</dd></div>
          {referral.externalReference && <div><dt>External referral reference</dt><dd>{referral.externalReference}</dd></div>}
          <div><dt>Status</dt><dd>{label(referral.status)}</dd></div>
          <div><dt>Urgency</dt><dd>{label(referral.urgency)}{referral.urgency && !referral.urgencyConfirmed ? ' (unconfirmed)' : ''}</dd></div>
          <div><dt>Specialty</dt><dd>{label(referral.specialty)}</dd></div>
          {referral.referringPractice && <div><dt>Referring practice</dt><dd>{referral.referringPractice}</dd></div>}
          <div><dt>Received</dt><dd>{formatInstant(referral.receivedAt, timezone)}</dd></div>
          <div><dt>Urgent booking deadline</dt><dd>{referral.urgentDeadlineAt ? formatInstant(referral.urgentDeadlineAt, timezone) : 'No deadline'}</dd></div>
        </dl>
      </section>
      <section className="panel" aria-labelledby="appointment-heading">
        <h2 id="appointment-heading">Appointment</h2>
        {referral.appointmentAt && (
          <div className="appointment-summary" role="status">
            <p><strong>{formatInstant(referral.appointmentAt, timezone)}</strong></p>
            {referral.urgentDeadlineAt && <div className="badges">
              <span className={`badge ${referral.appointmentAfterDeadline ? 'warning' : 'positive'}`}>
                {referral.appointmentAfterDeadline ? 'Appointment after deadline' : 'Appointment on time'}
              </span>
              {referral.bookedAt && <span className={`badge ${referral.bookedAfterDeadline ? 'warning' : 'positive'}`}>
                {referral.bookedAfterDeadline ? 'Booked after deadline' : 'Booked on time'}
              </span>}
            </div>}
          </div>
        )}
        {!canBook && <p className="notice">Only triaged or already booked referrals can be scheduled.</p>}
        {canBook && <form onSubmit={book} className="form-stack">
          <label>Appointment start
            <input type="datetime-local" step="0.001" required value={appointment} disabled={saving}
              onChange={(event) => setAppointment(event.target.value)} />
          </label>
          <label>UTC offset
            <input required value={offset} disabled={saving} onChange={(event) => setOffset(event.target.value)}
              aria-describedby="offset-help" maxLength={6} placeholder="+00:00" />
          </label>
          <p id="offset-help" className="field-help">Enter the offset in effect at the appointment, including any daylight-saving change. Use +00:00 for UTC.</p>
          {feedback && <div className={`notice ${feedback.failed ? 'error' : 'success'}`}>
            <p role={feedback.failed ? 'alert' : 'status'}>{feedback.message}</p>
            {feedback.conflict && <button className="secondary" type="button" onClick={reload}>Reload referral</button>}
          </div>}
          <button disabled={saving || feedback?.conflict}>{saving ? 'Saving appointment…' : action}</button>
        </form>}
      </section>
    </div>
  );
}

function LoadReferral({ api, id, timezone }: { api: Api; id: string; timezone: string }) {
  const load = useCallback((signal: AbortSignal) => api.getReferral(id, signal), [api, id]);
  const { result, reload } = useResource(load);
  if (result.type === 'loading') return <Loading>Loading referral…</Loading>;
  if (result.type === 'failed') return <ReadError message={result.message} retry={reload} />;
  return <ReferralBooking api={api} initial={result.value} timezone={timezone} reload={reload} />;
}

export function BookingPage({ api, id, timezone }: { api: Api; id?: string; timezone: string }) {
  return <>
    <div className="section-title page-title">
      <h1>Referral booking</h1>
      {id && <a className="button secondary" href="#/booking">Find another referral</a>}
    </div>
    {id ? <LoadReferral api={api} id={id} timezone={timezone} key={id} /> : <FindReferral />}
  </>;
}
