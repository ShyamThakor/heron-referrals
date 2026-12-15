import { useState, type FormEvent } from 'react';
import { ApiError, errorMessage, type Api, type ReferralDetails } from '../app/api';
import { useFormRequest } from '../app/resource';

const labels = { accept: 'Accept', reject: 'Reject', on_hold: 'Put on hold', seen: 'Mark Seen' };
type Action = keyof typeof labels;

export function ClinicalActions({ api, referral, refresh }: {
  api: Api; referral: ReferralDetails['referral']; refresh: () => void;
}) {
  const [draft, setDraft] = useState<{ action: Action; version: number; round: number }>();
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [submittedVersion, setSubmittedVersion] = useState<number>();
  const beginRequest = useFormRequest();
  const allowed: Action[] = referral.canDecide ? ['accept', 'reject', 'on_hold'] : referral.canMarkSeen ? ['seen'] : [];
  const stale = draft && (draft.version !== referral.version || !allowed.includes(draft.action));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || stale || saving || (draft.action !== 'accept' && !text.trim())) return;
    const signal = beginRequest();
    setSaving(true);
    setError('');
    try {
      if (draft.action === 'seen') {
        await api.markReferralSeen(referral.id, draft.version, text.trim(), signal);
      } else {
        await api.recordTriageDecision(referral.id, draft.action, draft.round, draft.version, text.trim(), signal);
      }
      if (signal.aborted) return;
      setMessage(draft.action === 'seen' ? 'Attendance recorded.' : 'Triage decision saved.');
      setSubmittedVersion(draft.version);
      setDraft(undefined);
      refresh();
    } catch (failure) {
      if (signal.aborted) return;
      setError(errorMessage(failure));
      if (failure instanceof ApiError && failure.status === 409) {
        setSubmittedVersion(draft.version);
        refresh();
      }
    } finally {
      if (!signal.aborted) setSaving(false);
    }
  }

  if (!allowed.length && !draft && !message) return null;
  return <section className="panel referral-detail-section">
    <h2>Clinical actions</h2>
    {message && <p role="status">{message}</p>}
    {!draft && submittedVersion !== referral.version && <div className="form-actions">
      {allowed.map((action) => <button key={action} type="button" className={action === 'reject' ? 'secondary' : undefined}
        onClick={() => {
          setDraft({ action, version: referral.version, round: referral.submissionRound });
          setText('');
          setError('');
          setMessage('');
        }}>{labels[action]}</button>)}
    </div>}
    {draft && <form className="form-stack" onSubmit={submit}>
      <h3>{labels[draft.action]}</h3>
      {draft.action === 'seen' ? <label>Appointment reference
        <input required maxLength={255} disabled={saving} value={text} onChange={(event) => setText(event.target.value)} />
      </label> : draft.action !== 'accept' && <label>{draft.action === 'reject' ? 'Rejection reason' : 'Reason for hold'}
        <textarea required maxLength={1000} disabled={saving} value={text} onChange={(event) => setText(event.target.value)} />
      </label>}
      {stale && <p role="status">The referral changed. Review the updated referral before starting another action.</p>}
      {error && <p role="alert" className="notice error">{error}</p>}
      <div className="form-actions">
        <button type="submit" disabled={saving || !!stale || submittedVersion === referral.version ||
          (draft.action !== 'accept' && !text.trim())}>{saving ? 'Saving…' : 'Confirm ' + labels[draft.action].toLowerCase()}</button>
        <button type="button" className="secondary" disabled={saving} onClick={() => setDraft(undefined)}>Cancel</button>
      </div>
    </form>}
  </section>;
}
