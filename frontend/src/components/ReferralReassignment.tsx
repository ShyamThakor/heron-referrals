import { useCallback, useRef, useState, type FormEvent } from 'react';
import { ApiError, errorMessage, type Api, type ReferralDetails } from '../app/api';
import { assignmentLabel, reviewerGroupNames, type ReviewerGroup } from '../app/referral-detail-types';
import { useFormRequest, useResource } from '../app/resource';
import { FormModal } from './FormModal';
import { Loading, ReadError } from './ReadState';

type Props = { api: Api; referral: ReferralDetails['referral']; refresh: () => void };

export function ReferralReassignment({ api, referral, refresh }: Props) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState('');
  return <>
    {referral.canReassign && <button type="button" className="secondary" aria-haspopup="dialog"
      onClick={() => { setMessage(''); setOpen(true); }}>Reassign reviewers</button>}
    {message && <p role="status">{message}</p>}
    {open && <ReassignmentModal api={api} referral={referral} refresh={refresh} dismiss={() => setOpen(false)}
      completed={() => { setOpen(false); setMessage('Reviewers reassigned.'); refresh(); }} />}
  </>;
}

function ReassignmentModal({ api, referral, refresh, dismiss, completed }: Props & {
  dismiss: () => void; completed: () => void;
}) {
  const [snapshot] = useState(referral);
  const [group, setGroup] = useState<ReviewerGroup>('named_users');
  const [ids, setIds] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const startRequest = useFormRequest();
  const load = useCallback((signal: AbortSignal) => api.getReassignmentOptions(snapshot.id, signal), [api, snapshot.id]);
  const { result, reload } = useResource(load);
  const options = result.type === 'ready' ? result.value : undefined;
  const stale = conflict || !referral.canReassign || referral.version !== snapshot.version ||
    (options && (options.version !== snapshot.version || options.submissionRound !== snapshot.submissionRound));
  const candidates = options?.candidates ?? [];
  const clinicianCount = candidates.filter(({ role }) => role === 'clinician').length;
  const adminCount = candidates.length - clinicianCount;
  const count = group === 'named_users' ? ids.length : group === 'all_clinicians' ? clinicianCount : adminCount;
  const valid = options && count > 0 && count >= options.remainingVotes;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid || stale || submitting.current) return;
    submitting.current = true;
    setSaving(true);
    setError('');
    const signal = startRequest();
    try {
      await api.reassignReferral(snapshot.id, {
        expectedVersion: snapshot.version, expectedSubmissionRound: snapshot.submissionRound,
        eligibleGroup: group, eligibleUserIds: group === 'named_users' ? ids : [],
      }, signal);
      if (!signal.aborted) completed();
    } catch (failure) {
      if (signal.aborted) return;
      setError(errorMessage(failure));
      if (failure instanceof ApiError && failure.status === 409) {
        setConflict(true);
        refresh();
      }
    } finally {
      submitting.current = false;
      if (!signal.aborted) setSaving(false);
    }
  }

  return <FormModal dialog={dialog} title="Reassign reviewers" saving={saving}
    onDismiss={() => { if (!submitting.current) dismiss(); }} onSubmit={submit}
    footer={<>
      <button type="button" className="secondary" disabled={saving} onClick={dismiss}>Cancel</button>
      <button type="submit" disabled={!valid || !!stale || saving}>{saving ? 'Saving…' : 'Save assignment'}</button>
    </>}>
    <p>Current assignment · {assignmentLabel({ group: snapshot.reviewerGroup, reviewerNames: snapshot.reviewerNames })}</p>
    {stale && <p className="notice warning" role="status">The referral changed. Close this dialog and review the latest assignment.</p>}
    {error && <p className="notice error" role="alert">{error}</p>}
    {result.type === 'loading' && <Loading>Loading eligible reviewers…</Loading>}
    {result.type === 'failed' && <ReadError message={result.message} retry={reload} />}
    {options && <fieldset className="form-stack" disabled={saving || !!stale}>
      <legend>New assignment</legend>
      <p className="field-help">Round {snapshot.submissionRound} · {options.remainingVotes} remaining {options.remainingVotes === 1 ? 'acceptance' : 'acceptances'}</p>
      <label>Reviewer group
        <select value={group} onChange={(event) => setGroup(event.target.value as ReviewerGroup)}>
          <option value="named_users">{reviewerGroupNames.named_users}</option>
          <option value="all_clinicians" disabled={!clinicianCount || clinicianCount < options.remainingVotes}>{reviewerGroupNames.all_clinicians} ({clinicianCount} eligible)</option>
          <option value="all_admins" disabled={!adminCount || adminCount < options.remainingVotes}>{reviewerGroupNames.all_admins} ({adminCount} eligible)</option>
        </select>
      </label>
      {group === 'named_users' && (candidates.length ? candidates.map((candidate) =>
        <label className="check-row" key={candidate.id}>
          <input type="checkbox" checked={ids.includes(candidate.id)} onChange={(event) => {
            const checked = event.target.checked;
            setIds((current) => checked ? [...current, candidate.id] : current.filter((id) => id !== candidate.id));
          }} />
          <span>{candidate.name} · {candidate.role === 'admin' ? 'Admin' : 'Clinician'}
            <span className="referral-cell-note">{candidate.email}</span>
          </span>
        </label>) : <p>No eligible named reviewers.</p>)}
    </fieldset>}
  </FormModal>;
}
