import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, errorMessage, type Api, type ReferralDetails } from '../app/api';
import { formatDate, label } from '../app/format';
import type { PatientIdentity, SubmissionResult } from '../app/intake-types';
import { useLiveRefresh } from '../app/live';
import { useFormRequest, useResource } from '../app/resource';
import { FormModal } from '../components/FormModal';
import { PageHeader } from '../components/PageHeader';
import { Loading, ReadError } from '../components/ReadState';
import { SubmissionRounds } from '../components/ReferralDetailSections';
import { ReferralLetter } from '../components/ReferralLetter';
import { ReferralStatus } from '../components/ReferralStatus';

const urgencies = ['routine', 'soon', 'urgent'];
const specialties = ['cardiology', 'dermatology', 'orthopaedics', 'neurology', 'gastroenterology', 'other'];
const statusLabels = { pending: 'Queued', processing: 'Processing', completed: 'Completed', failed: 'Failed' };

function reviewedValues(details: ReferralDetails) {
  const { referral, reviewedPatient, extraction } = details;
  return {
    fullName: (reviewedPatient ? reviewedPatient.fullName : extraction?.patientName) ?? '',
    dateOfBirth: (reviewedPatient ? reviewedPatient.dateOfBirth : extraction?.patientDob) ?? '',
    clinicMrn: (reviewedPatient ? reviewedPatient.clinicMrn : extraction?.patientMrn) ?? '',
    urgency: referral.urgency ?? '', specialty: referral.specialty ?? '',
    referringPractice: referral.referringPractice ?? '', referringDoctor: referral.referringDoctor ?? '',
    letterDate: referral.letterDate ?? '',
  };
}

type Values = ReturnType<typeof reviewedValues>;
type Field = keyof Values;
type Operation = 'save' | 'link' | 'submit' | 'retry' | 'refresh';

function identity(values: Pick<Values, 'fullName' | 'dateOfBirth' | 'clinicMrn'>): PatientIdentity {
  return { fullName: values.fullName.trim() || null, dateOfBirth: values.dateOfBirth || null, clinicMrn: values.clinicMrn.trim() || null };
}

function SourceValue({ original, confidence, corrected }: {
  original: string | null | undefined; confidence: number | null | undefined; corrected: boolean;
}) {
  if (!original) return <span className="field-help">Missing in extraction{corrected && ' · Corrected'}</span>;
  const percent = typeof confidence === 'number' && confidence >= 0 && confidence <= 1 ? Math.round(confidence * 100) : null;
  return <span className={percent !== null && percent < 80 ? 'intake-low-confidence' : 'field-help'}>
    Extracted {original}{percent !== null && ` · ${percent}% confidence`}{corrected && ' · Corrected'}
  </span>;
}

function IntakeSteps({ step }: { step: number }) {
  return <ol className="intake-steps" aria-label="Intake progress">
    {['Upload', 'Review', 'Patient', 'Submit'].map((name, index) => <li key={name}
      aria-current={step === index ? 'step' : undefined}>
      <span aria-hidden="true">{index < step ? '✓' : index + 1}</span>{name}
    </li>)}
  </ol>;
}

export function ReferralIntakePage({ api, id, timezone, uploaded }: {
  api: Api; id: string; timezone?: string; uploaded?: boolean;
}) {
  const load = useCallback((signal: AbortSignal) => api.getReferral(id, signal), [api, id]);
  const { result, reload, refresh, refreshError } = useResource(load, true);
  useLiveRefresh(refresh, id, reload);
  const status = result.type === 'ready' ? result.value.document?.processingStatus : undefined;
  useEffect(() => {
    if (status !== 'pending' && status !== 'processing') return;
    const timer = window.setTimeout(refresh, 5000);
    return () => window.clearTimeout(timer);
  }, [result, status, refresh]);

  return <>
    <PageHeader title="Referral intake">
      <a className="button secondary" href="#/referrals">Back to referrals</a>
      <a className="button secondary" href={`#/referrals/${id}`}>Referral details</a>
    </PageHeader>
    {uploaded && <p className="notice success" role="status">Referral uploaded. The original PDF is saved.</p>}
    {refreshError && <ReadError message={refreshError} retry={refresh} />}
    {result.type === 'loading' && <Loading>Loading referral…</Loading>}
    {result.type === 'failed' && <ReadError message={result.message} retry={reload} />}
    {result.type === 'ready' && <IntakeReview key={id} api={api} details={result.value} timezone={timezone} refresh={refresh} />}
  </>;
}

function IntakeReview({ api, details, timezone, refresh }: {
  api: Api; details: ReferralDetails; timezone?: string; refresh: () => void;
}) {
  const [saved, setSaved] = useState<ReferralDetails>();
  const latest = saved && saved.referral.version > details.referral.version ? saved : details;
  const { referral, patient, document, extraction, patientMatching } = latest;
  const [changes, setChanges] = useState<Partial<Values>>({});
  const [editVersion, setEditVersion] = useState<number>();
  const [selected, setSelected] = useState('');
  const [newPatient, setNewPatient] = useState<Pick<Values, 'fullName' | 'dateOfBirth' | 'clinicMrn'>>();
  const [busy, setBusy] = useState<Operation>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [lastSubmission, setSubmission] = useState<SubmissionResult>();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const submitDialog = useRef<HTMLDialogElement>(null);
  const inFlight = useRef(false);
  const begin = useFormRequest();
  const values = { ...reviewedValues(latest), ...changes };
  const dirty = Object.keys(changes).length > 0;
  const stale = editVersion !== undefined && editVersion !== referral.version;
  const received = referral.status === 'received';
  const hold = referral.status === 'on_hold';
  const editable = received || hold;
  const submission = lastSubmission && (
    referral.submissionRound < lastSubmission.submissionRound ||
    (referral.submissionRound === lastSubmission.submissionRound && referral.status === lastSubmission.status)
  ) ? lastSubmission : undefined;
  const reviewIdentity = received && !patient;
  const processing = document?.processingStatus;
  const waitingForExtraction = processing === 'pending' || processing === 'processing';
  const reviewReady = referral.urgencyConfirmed && referral.specialtyConfirmed && Boolean(referral.urgency && referral.specialty);
  const patientReady = Boolean(patient);
  const canMatch = reviewIdentity && reviewReady && Boolean(latest.reviewedPatient) && !dirty;
  const canSubmit = editable && patientReady && reviewReady && !dirty && !waitingForExtraction;

  function change(field: Field, value: string) {
    setEditVersion(editVersion ?? referral.version);
    setChanges((previous) => ({ ...previous, [field]: value }));
    setNotice('');
    setError('');
  }

  async function run(operation: Operation, work: (signal: AbortSignal) => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(operation);
    setNotice('');
    setError('');
    const signal = begin();
    try { await work(signal); }
    catch (failure) {
      if (!signal.aborted) {
        setError(errorMessage(failure));
        if (failure instanceof ApiError && failure.status === 409) refresh();
      }
    } finally {
      inFlight.current = false;
      if (!signal.aborted) setBusy(undefined);
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (stale || waitingForExtraction || !editable) return;
    void run('save', async (signal) => {
      const next = await api.saveReferralReview(referral.id, {
        expectedVersion: editVersion ?? referral.version,
        urgency: values.urgency, specialty: values.specialty, letterDate: values.letterDate || null,
        referringPractice: values.referringPractice.trim() || null, referringDoctor: values.referringDoctor.trim() || null,
        ...(reviewIdentity ? { reviewedPatient: identity(values) } : {}),
      }, signal);
      if (signal.aborted) return;
      setSaved(next);
      setChanges({});
      setEditVersion(undefined);
      setSelected('');
      setNewPatient(undefined);
      setNotice('Review saved.');
      refresh();
    });
  }

  function link(selection: { patientId: string } | { createPatient: PatientIdentity }) {
    if (!canMatch) return;
    void run('link', async (signal) => {
      await api.confirmReferralPatient(referral.id, referral.version, selection, signal);
      if (signal.aborted) return;
      setNewPatient(undefined);
      setSelected('');
      setNotice('Patient confirmed. Updating the referral…');
      const next = await api.getReferral(referral.id, signal);
      if (!signal.aborted) { setSaved(next); setNotice('Patient confirmed.'); refresh(); }
    });
  }

  function confirmSubmit(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    void run('submit', async (signal) => {
      const next = await api.submitReferral(referral.id, referral.version, referral.submissionRound, signal);
      if (signal.aborted) return;
      setConfirmOpen(false);
      setSubmission(next);
      refresh();
    });
  }

  const step = submission || !editable || (patientReady && reviewReady) ? 3 : canMatch ? 2 : 1;
  const outcome = submission?.status ?? referral.status;
  const compare = (field: Field, raw: string | null | undefined) => Boolean(
    (raw || values[field]) && (raw ?? '') !== values[field] && (raw != null || changes[field] !== undefined || latest.reviewedPatient || reviewReady),
  );
  const fields: { key: Field; title: string; raw: string | null | undefined; confidence?: number | null; type?: 'date'; max?: number; choices?: string[] }[] = [
    { key: 'urgency', title: 'Urgency', raw: extraction?.urgency, confidence: extraction?.urgencyConfidence, choices: urgencies },
    { key: 'specialty', title: 'Specialty', raw: extraction?.suggestedSpecialty, confidence: extraction?.suggestedSpecialtyConfidence, choices: specialties },
    { key: 'referringPractice', title: 'Referring practice', raw: extraction?.referringPractice, confidence: extraction?.referringPracticeConfidence, max: 255 },
    { key: 'referringDoctor', title: 'Referring clinician', raw: extraction?.referringDoctor, confidence: extraction?.referringDoctorConfidence, max: 255 },
    { key: 'letterDate', title: 'Letter date', raw: extraction?.letterDate, confidence: extraction?.letterDateConfidence, type: 'date' },
    ...(reviewIdentity ? [
      { key: 'fullName', title: 'Patient name', raw: extraction?.patientName, confidence: extraction?.patientNameConfidence, max: 255 },
      { key: 'dateOfBirth', title: 'Date of birth', raw: extraction?.patientDob, confidence: extraction?.patientDobConfidence, type: 'date' },
      { key: 'clinicMrn', title: 'MRN', raw: extraction?.patientMrn, confidence: extraction?.patientMrnConfidence, max: 64 },
    ] as const : []),
  ];

  return <>
    <div className="section-title"><IntakeSteps step={step} /><ReferralStatus status={outcome} /></div>
    {hold && <p className="notice warning">On hold{referral.onHoldComment && ` · ${referral.onHoldComment}`}</p>}
    {error && <p className="notice error" role="alert">{error}</p>}
    {notice && <p className="notice success" role="status">{notice}</p>}
    {submission || !editable ? <section className="panel form-stack">
      <h2>{submission ? outcome === 'rejected' ? 'Referral rejected by a triage rule' : 'Referral sent to triage' : 'Intake is closed'}</h2>
      <p>{referral.decidingRuleName ?? submission?.evaluation.matchedRuleName ?? 'No deciding rule recorded'}</p>
      {(referral.reviewerGroup ?? submission?.evaluation.eligibleGroup) && <p>Reviewer group · {label(referral.reviewerGroup ?? submission?.evaluation.eligibleGroup ?? null)}</p>}
      {!!referral.reviewerNames?.length && <p>Named reviewers · {referral.reviewerNames.join(', ')}</p>}
      {submission?.evaluation.rejectionReason && <p>{submission.evaluation.rejectionReason}</p>}
      <details><summary>Submission round history</summary>
        <SubmissionRounds api={api} id={referral.id} timezone={timezone} />
      </details>
      <div className="page-controls"><a className="button secondary" href={`#/referrals/${referral.id}`}>View referral details</a></div>
    </section> : <>
      <div className="intake-review-grid">
        <ReferralLetter api={api} referralId={referral.id} document={document} />
        <div className="intake-review-sections">
          {document && <section className="panel form-stack">
            <div className="section-title"><h2>Extraction status</h2>{processing && <span className={`badge ${processing === 'failed' ? 'rejected' : processing === 'completed' ? 'positive' : 'pending'}`}>{statusLabels[processing]}</span>}</div>
            {waitingForExtraction && <Loading>The referral letter is being processed. You can return to this referral later.</Loading>}
            {processing === 'failed' && <>
              <p>The original PDF is saved. Retry extraction or enter the information manually.</p>
              <button className="secondary" type="button" disabled={!!busy || dirty} onClick={() => void run('retry', async (signal) => {
                await api.retryReferralExtraction(referral.id, document.id, signal);
                refresh();
              })}>Retry extraction</button>
              {dirty && <p className="field-help">Save your edits before retrying.</p>}
            </>}
          </section>}
          {!waitingForExtraction && <form className="panel form-stack" onSubmit={save}>
            <h2>Review extracted information</h2>
            {stale && <div className="notice warning" role="status">
              <p>The referral changed while you were editing. Your edits are still here.</p>
              <button type="button" className="secondary" onClick={() => setEditVersion(referral.version)}>Keep edits on the latest referral</button>
            </div>}
            {fields.map(({ key, title, raw, confidence, type, max, choices }) => <label key={key}>
              {title}
              {choices ? <select value={values[key]} required disabled={!!busy} onChange={(event) => change(key, event.target.value)}>
                <option value="">Select {title.toLowerCase()}</option>
                {choices.map((choice) => <option key={choice} value={choice}>{label(choice)}</option>)}
              </select> : <input type={type ?? 'text'} value={values[key]} maxLength={max} disabled={!!busy}
                min={type === 'date' ? '1000-01-01' : undefined} max={type === 'date' ? '9999-12-31' : undefined}
                onChange={(event) => change(key, event.target.value)} />}
              <SourceValue original={raw && (type === 'date' ? formatDate(raw) : choices ? label(raw) : raw)}
                confidence={confidence} corrected={compare(key, raw)} />
            </label>)}
            <button type="submit" disabled={!!busy || stale}>{busy === 'save' ? 'Saving…' : 'Save review'}</button>
          </form>}
        </div>
      </div>
      <section className="panel form-stack">
        <h2>Patient confirmation</h2>
        {patient ? <p><strong>{patient.fullName}</strong> · {formatDate(patient.dateOfBirth)}{patient.clinicMrn && ` · MRN ${patient.clinicMrn}`}</p>
          : !canMatch ? <p className="field-help">{hold ? 'No patient is linked. This referral cannot be resubmitted.' : 'Save the reviewed information to check for matching patients.'}</p>
          : <>
            <p>{patientMatching?.matches.length ? 'Select the correct patient and confirm the link.'
              : patientMatching?.outcome === 'insufficient_data' ? 'Enter an MRN or name and date of birth to check for a match.'
              : 'No matching patient was found for the reviewed identity.'}</p>
            {!!patientMatching?.matches.length && <fieldset className="form-stack"><legend>Suggested patients</legend>
              {patientMatching.matches.map((match) => <label className="check-row" key={match.id}>
                <input name="patient-match" type="radio" checked={selected === match.id} disabled={!!busy}
                  onChange={() => { setSelected(match.id); setNewPatient(undefined); }} />
                <span>{match.fullName} · {formatDate(match.dateOfBirth)}{match.clinicMrn && ` · MRN ${match.clinicMrn}`}</span>
              </label>)}
            </fieldset>}
            <div className="page-controls">
              {!!patientMatching?.matches.length && <button type="button" disabled={!patientMatching.matches.some(({ id }) => id === selected) || !!busy}
                onClick={() => link({ patientId: selected })}>Confirm selected patient</button>}
              <button type="button" className="secondary" disabled={!!busy} onClick={() => {
                setSelected('');
                setNewPatient({ fullName: values.fullName, dateOfBirth: values.dateOfBirth, clinicMrn: values.clinicMrn });
              }}>Create a new patient</button>
              <button type="button" className="secondary" disabled={!!busy} onClick={() => void run('refresh', async (signal) => {
                const next = await api.getReferral(referral.id, signal);
                if (!signal.aborted) { setSaved(next); refresh(); }
              })}>Refresh matches</button>
            </div>
            {newPatient && <form className="form-stack intake-patient-form" onSubmit={(event) => {
              event.preventDefault();
              link({ createPatient: identity(newPatient) });
            }}>
              <h3>New patient</h3>
              <label>New patient name<input value={newPatient.fullName} required maxLength={255} disabled={!!busy}
                onChange={(event) => setNewPatient({ ...newPatient, fullName: event.target.value })} /></label>
              <label>New patient date of birth<input type="date" value={newPatient.dateOfBirth} required disabled={!!busy}
                onChange={(event) => setNewPatient({ ...newPatient, dateOfBirth: event.target.value })} /></label>
              <label>New patient MRN<input value={newPatient.clinicMrn} maxLength={64} disabled={!!busy}
                onChange={(event) => setNewPatient({ ...newPatient, clinicMrn: event.target.value })} /></label>
              <div className="page-controls">
                <button type="submit" disabled={!!busy}>Create and link patient</button>
                <button type="button" className="secondary" disabled={!!busy} onClick={() => setNewPatient(undefined)}>Cancel</button>
              </div>
            </form>}
          </>}
      </section>
      <section className="panel form-stack">
        <h2>{hold ? 'Resubmit for triage' : 'Submit for triage'}</h2>
        {!canSubmit && <p className="field-help">Save the review, confirm urgency and specialty, and link a patient before submitting.</p>}
        <button type="button" disabled={!canSubmit || !!busy} onClick={() => { setError(''); setConfirmOpen(true); }}>
          {hold ? 'Resubmit referral' : 'Submit referral'}
        </button>
        {hold && <details><summary>Previous submission rounds</summary>
          <SubmissionRounds api={api} id={referral.id} timezone={timezone} />
        </details>}
      </section>
    </>}
    {confirmOpen && <FormModal dialog={submitDialog} title={hold ? 'Confirm resubmission' : 'Confirm submission'} saving={busy === 'submit'}
      onDismiss={() => { if (!inFlight.current) setConfirmOpen(false); }} onSubmit={confirmSubmit}
      footer={<div className="page-controls">
        <button className="secondary" type="button" disabled={!!busy} onClick={() => setConfirmOpen(false)}>Cancel</button>
        <button type="submit" disabled={!!busy || !canSubmit}>{hold ? 'Resubmit for triage' : 'Submit for triage'}</button>
      </div>}>
      <p>The organisation’s triage rules will determine the referral’s next status and reviewer assignment.</p>
      {error && <p className="notice error" role="alert">{error}</p>}
    </FormModal>}
  </>;
}
