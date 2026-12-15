import { useCallback, useState, type FormEvent } from 'react';
import { errorMessage, type Api, type ReferralDetails } from '../app/api';
import { formatDate, formatInstant, label } from '../app/format';
import { useLiveRefresh } from '../app/live';
import { useFormRequest, useResource } from '../app/resource';
import { assignmentLabel, type TriageNote } from '../app/referral-detail-types';
import { Loading, ReadError } from './ReadState';
import { ReferralLetter } from './ReferralLetter';

const processingLabels = { pending: 'Queued', processing: 'Processing', completed: 'Completed', failed: 'Failed' };
const workflowLabels: Record<string, string> = {
  'referral.uploaded': 'Referral received',
  'referral.triage_reassigned': 'Reviewers reassigned',
  'referral.booked': 'Booked',
  'referral.rebooked': 'Rebooked',
  'referral.seen': 'Seen',
};
const decisionLabels: Record<string, string> = { accept: 'Accepted', reject: 'Rejected', on_hold: 'Put on hold' };

export function ReferralDetailSections({ api, details, timezone, canReadNotes }: {
  api: Api; details: ReferralDetails; timezone?: string; canReadNotes: boolean;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const { referral, document, extraction, workflowEvents } = details;
  const status = document?.processingStatus;
  const fields = extraction ? [
    ['Patient name', extraction.patientName, extraction.patientNameConfidence],
    ['Date of birth', formatDate(extraction.patientDob), extraction.patientDobConfidence],
    ['Medical record number', extraction.patientMrn, extraction.patientMrnConfidence],
    ['Suggested specialty', extraction.suggestedSpecialty && label(extraction.suggestedSpecialty), extraction.suggestedSpecialtyConfidence],
    ['Urgency', extraction.urgency && label(extraction.urgency), extraction.urgencyConfidence],
    ['Referring practice', extraction.referringPractice, extraction.referringPracticeConfidence],
    ['Referring clinician', extraction.referringDoctor, extraction.referringDoctorConfidence],
    ['Letter date', formatDate(extraction.letterDate), extraction.letterDateConfidence],
  ] as const : [];

  return <>
    <ReferralLetter key={document?.id} api={api} referralId={referral.id} document={document} />
    <section className="panel referral-detail-section" aria-labelledby="referral-extraction-heading">
      <div className="section-title">
        <h2 id="referral-extraction-heading">PDF extraction</h2>
        {status && <span className={`badge ${status === 'failed' ? 'rejected' : status === 'completed' ? 'positive' : 'pending'}`}>
          {processingLabels[status]}
        </span>}
      </div>
      {status === 'failed' ? <p className="notice warning">The letter could not be read automatically. You can still open the original PDF.</p>
        : status === 'pending' || status === 'processing' ? <p className="field-help">Extracted values will appear when processing finishes.</p>
        : fields.length ? <dl className="facts">
          {fields.map(([name, value, confidence]) => {
            const hasValue = Boolean(value && value !== '—');
            return <div key={name}><dt>{name}</dt><dd>{hasValue ? value : '—'}
              {hasValue && <span className="referral-cell-note">{confidence != null && confidence >= 0 && confidence <= 1
                ? `${Math.round(confidence * 100)}% confidence` : 'Confidence unavailable'}</span>}
            </dd></div>;
          })}
        </dl> : <p className="field-help">No extracted values are available.</p>}
    </section>
    <section className="panel referral-detail-section" aria-labelledby="referral-history-heading">
      <h2 id="referral-history-heading">Triage and workflow history</h2>
      <dl className="facts">
        <div><dt>Deciding rule</dt><dd>{referral.decidingRuleName ?? 'No deciding rule recorded'}</dd></div>
        {referral.reviewerGroup && <div><dt>Reviewer group</dt><dd>{label(referral.reviewerGroup)}</dd></div>}
        {referral.reviewerNames?.length > 0 && <div><dt>Named reviewers</dt><dd>{referral.reviewerNames.join(', ')}</dd></div>}
        {referral.priority && <div><dt>Priority</dt><dd>{label(referral.priority)}</dd></div>}
      </dl>
      <details onToggle={(event) => setHistoryOpen(event.currentTarget.open)}>
        <summary>Submission rounds and workflow events</summary>
        {historyOpen && <>
          <SubmissionRounds api={api} id={referral.id} timezone={timezone} />
          <h3 className="detail-label">Workflow events</h3>
          <ol className="referral-events">
            {!workflowEvents?.some((event) => event.action === 'referral.uploaded') &&
              <li><strong>Referral received</strong><p>{formatInstant(referral.receivedAt, timezone)}</p></li>}
            {workflowEvents?.map((event) => <li key={event.id}>
              <strong>{workflowLabels[event.action] ?? label(event.action)}</strong>
              <p>{formatInstant(event.at, timezone)}{event.actorName && ` · ${event.actorName}`}</p>
              {event.assignmentChange && <>
                <p>Round {event.assignmentChange.submissionRound}</p>
                <p>Previous assignment · {assignmentLabel(event.assignmentChange.previous)}</p>
                <p>New assignment · {assignmentLabel(event.assignmentChange.next)}</p>
              </>}
              {event.action === 'referral.seen' && referral.appointmentReference && <p>Appointment reference {referral.appointmentReference}</p>}
            </li>)}
          </ol>
        </>}
      </details>
    </section>
    {canReadNotes && <section className="panel referral-detail-section" aria-labelledby="referral-notes-heading">
      <h2 id="referral-notes-heading">Private triage notes</h2>
      <details onToggle={(event) => setNotesOpen(event.currentTarget.open)}>
        <summary>View private triage notes</summary>
        {notesOpen && <TriageNotes api={api} id={referral.id} timezone={timezone} />}
      </details>
    </section>}
  </>;
}

export function SubmissionRounds({ api, id, timezone }: { api: Api; id: string; timezone?: string }) {
  const load = useCallback((signal: AbortSignal) => api.getSubmissionHistory(id, signal), [api, id]);
  const { result, reload, refresh } = useResource(load);
  useLiveRefresh(refresh, id, reload);
  if (result.type === 'loading') return <Loading>Loading submission rounds…</Loading>;
  if (result.type === 'failed') return <ReadError message={result.message} retry={reload} />;
  if (!result.value.rounds.length) return <p className="field-help">No triage submissions recorded.</p>;
  return <ol className="referral-events">
    {result.value.rounds.map((round) => <li key={round.submissionRound}>
      <h3>Round {round.submissionRound}</h3>
      {round.submittedAt && <p>{round.submissionAction === 'referral.resubmitted' ? 'Resubmitted' : 'Submitted for triage'} · {formatInstant(round.submittedAt, timezone)}
        {round.submittedByName && ` · ${round.submittedByName}`}</p>}
      <p>{round.decidingRuleName ?? 'No deciding rule recorded'}{round.evaluation?.matchedRuleId === null && ' (fallback rule)'}</p>
      {round.evaluation?.eligibleGroup && <p>Assigned to {label(round.evaluation.eligibleGroup)}
        {round.requiredAcceptances != null && ` · ${round.requiredAcceptances} required`}</p>}
      {round.outcome === 'auto_reject' && <p>Automatically rejected{round.rejectionReason && ` · ${round.rejectionReason}`}</p>}
      {round.outcome !== 'auto_reject' && round.rejectionReason && !round.decisions.some(({ decision }) => decision === 'reject') &&
        <p>Rejected · {round.rejectionReason}</p>}
      {round.onHoldComment && !round.decisions.some(({ decision }) => decision === 'on_hold') &&
        <p>Put on hold · {round.onHoldComment}</p>}
      {round.decisions.length ? <ul className="referral-events">
        {round.decisions.map((decision) => <li key={decision.id}>
          <strong>{decisionLabels[decision.decision] ?? label(decision.decision)}</strong>
          <p>{formatInstant(decision.decidedAt, timezone)}{decision.decidedByName && ` · ${decision.decidedByName}`}</p>
          {decision.comment && <p>{decision.comment}</p>}
        </li>)}
      </ul> : round.outcome !== 'auto_reject' && <p>No reviewer decisions recorded.</p>}
    </li>)}
  </ol>;
}

function TriageNotes({ api, id, timezone }: { api: Api; id: string; timezone?: string }) {
  const load = useCallback((signal: AbortSignal) => api.getTriageNotes(id, signal), [api, id]);
  const { result, reload, refresh } = useResource(load);
  const beginRequest = useFormRequest();
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [editing, setEditing] = useState<TriageNote>();

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !draft.trim()) return;
    const signal = beginRequest();
    setSaving(true);
    setError('');
    setSaved(false);
    try {
      if (editing) await api.editTriageNote(id, editing.id, draft.trim(), editing.updatedAt, signal);
      else await api.createTriageNote(id, draft.trim(), signal);
      if (signal.aborted) return;
      setDraft('');
      setEditing(undefined);
      setSaved(true);
      refresh();
    } catch (failure) {
      if (!signal.aborted) setError(errorMessage(failure));
    } finally {
      if (!signal.aborted) setSaving(false);
    }
  }

  if (result.type === 'loading') return <Loading>Loading private triage notes…</Loading>;
  if (result.type === 'failed') return <ReadError message={result.message} retry={reload} />;
  return <>
    {result.value.notes.length ? <ul className="referral-events">
      {result.value.notes.map((note) => <li key={note.id}>
        <p>{note.authorName && `${note.authorName} · `}{formatInstant(note.createdAt, timezone)}</p>
        {note.submissionRound != null && <p>Round {note.submissionRound}</p>}
        <p className="triage-note-text">{note.noteText}</p>
        {note.canEdit && <button type="button" className="secondary" disabled={saving || !!draft.trim()} onClick={() => {
          setEditing(note);
          setDraft(note.noteText);
          setError('');
          setSaved(false);
        }}>Edit note</button>}
      </li>)}
    </ul> : <p className="field-help">No triage notes recorded.</p>}
    <form className="form-stack" onSubmit={save}>
      <label>{editing ? 'Edit private triage note' : 'New private triage note'}
        <textarea required value={draft} disabled={saving} onChange={(event) => {
          setDraft(event.target.value);
          setSaved(false);
        }} />
      </label>
      {error && <p className="notice error" role="alert">{error}</p>}
      {saved && <p role="status">Triage note saved.</p>}
      <div className="form-actions">
        <button type="submit" disabled={saving || !draft.trim()}>{saving ? 'Saving…' : 'Save note'}</button>
        {editing && <button type="button" className="secondary" disabled={saving} onClick={() => {
          setEditing(undefined);
          setDraft('');
          setError('');
        }}>Cancel edit</button>}
      </div>
    </form>
  </>;
}
