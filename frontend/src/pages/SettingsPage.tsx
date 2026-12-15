import { useState, type FormEvent } from 'react';
import { errorMessage, type Api, type Settings } from '../app/api';
import { useFormRequest, useResource } from '../app/resource';
import { Loading, ReadError } from '../components/ReadState';

function SettingsForm({ initial, api }: { initial: Settings; api: Api }) {
  const [timezone, setTimezone] = useState(initial.timezone);
  const [hours, setHours] = useState(String(initial.urgentDeadlineBusinessHours));
  const [feedback, setFeedback] = useState<{ message: string; failed?: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const beginRequest = useFormRequest();

  async function save(event: FormEvent) {
    event.preventDefault();
    const zone = timezone.trim();
    try {
      if (!/^[a-z][a-z0-9_+/-]{0,63}$/i.test(zone)) throw new Error();
      new Intl.DateTimeFormat(undefined, { timeZone: zone });
    } catch {
      setFeedback({ message: 'Enter a valid IANA timezone, such as Europe/London or UTC.', failed: true });
      return;
    }
    const duration = Number(hours);
    if (!Number.isInteger(duration) || duration < 1 || duration > 8760) {
      setFeedback({ message: 'Enter a whole number from 1 to 8,760 business hours.', failed: true });
      return;
    }
    const signal = beginRequest();
    setSaving(true);
    setFeedback(null);
    try {
      const saved = await api.saveSettings({ timezone: zone, urgentDeadlineBusinessHours: duration }, signal);
      if (signal.aborted) return;
      setTimezone(saved.timezone);
      setHours(String(saved.urgentDeadlineBusinessHours));
      setFeedback({ message: 'Organisation settings saved.' });
    } catch (error) {
      if (!signal.aborted) setFeedback({ message: errorMessage(error), failed: true });
    } finally {
      if (!signal.aborted) setSaving(false);
    }
  }

  return (
    <form className="panel form-stack narrow" onSubmit={save}>
      <label>Organisation timezone
        <input value={timezone} onChange={(event) => { setTimezone(event.target.value); setFeedback(null); }}
          disabled={saving} required maxLength={64} aria-describedby="timezone-help" spellCheck={false} />
      </label>
      <p className="field-help" id="timezone-help">Use an IANA timezone, such as Europe/London.</p>
      <label>Urgent deadline (business hours)
        <input type="number" min={1} max={8760} step={1} value={hours} onChange={(event) => {
          setHours(event.target.value); setFeedback(null);
        }} disabled={saving} required aria-describedby="hours-help" />
      </label>
      <p className="field-help" id="hours-help">Default 48 hours. Business hours run Monday to Friday, 08:00–18:00 in the organisation timezone.</p>
      {feedback && <p className={`notice ${feedback.failed ? 'error' : 'success'}`} role={feedback.failed ? 'alert' : 'status'}>{feedback.message}</p>}
      <button disabled={saving}>{saving ? 'Saving…' : 'Save settings'}</button>
    </form>
  );
}

export function SettingsPage({ api }: { api: Api }) {
  const { result, reload } = useResource(api.getSettings);
  return (
    <>
      <h1>Organisation settings</h1>
      {result.type === 'loading' && <Loading>Loading organisation settings…</Loading>}
      {result.type === 'failed' && <ReadError message={result.message} retry={reload} />}
      {result.type === 'ready' && <SettingsForm api={api} initial={result.value} />}
    </>
  );
}
