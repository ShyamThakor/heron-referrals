import { Timestamp } from '../components/Timestamp';
import { DataTable } from '../components/DataTable';
import { Pagination } from '../components/Pagination';
import { useClientPagination } from '../app/pagination';
import { PageHeader } from '../components/PageHeader';
import { useCallback, useState, type FormEvent } from 'react';
import { webhookEvents, type KeyScope, type Webhook, type WebhookEvent } from '../app/admin-types';
import { errorMessage, type Api } from '../app/api';
import { formatInstant, label } from '../app/format';
import { useFormRequest, useResource } from '../app/resource';
import { Loading, ReadError } from '../components/ReadState';

export function IntegrationsPage({ api, timezone }: { api: Api; timezone?: string }) {
  return <><PageHeader title="Partner integrations" /><PartnerKeys api={api} timezone={timezone} /><Webhooks api={api} timezone={timezone} /></>;
}

function PartnerKeys({ api, timezone }: { api: Api; timezone?: string }) {
  const { result, reload } = useResource(api.listKeys);
  const page = useClientPagination(result.type === 'ready' ? result.value.keys : []);
  const [scope, setScope] = useState<KeyScope>('read-only');
  const [expires, setExpires] = useState('');
  const [secret, setSecret] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useFormRequest();
  async function run(action: (signal: AbortSignal) => Promise<void>, success: string) {
    setBusy(true); setError(''); setSecret(''); setMessage('');
    const signal = request();
    try { await action(signal); if (!signal.aborted) { reload(); setMessage(success); } }
    catch (failure) { if (!signal.aborted) setError(errorMessage(failure)); }
    finally { if (!signal.aborted) setBusy(false); }
  }
  return <section className="panel form-stack">
    <h2>Partner API keys</h2>
    <form className="form-stack compact-form" onSubmit={(event) => {
      event.preventDefault();
      void run(async (signal) => {
        const { key } = await api.createKey(scope, expires.trim() || undefined, signal);
        if (!signal.aborted) setSecret(key.secret);
      }, 'Partner key created.');
    }}>
      <div className="filters">
        <label>Access<select value={scope} onChange={(event) => setScope(event.target.value as KeyScope)}>
          <option value="read-only">Read-only</option><option value="read-write">Read-write</option>
        </select></label>
        <label>Expiry (optional)<input value={expires} placeholder="ISO 8601 with offset" onChange={(event) => setExpires(event.target.value)} /></label>
      </div>
      <button disabled={busy}>Create key</button>
    </form>
    {error && <p className="notice error" role="alert">{error}</p>}
    {message && <p className="notice success" role="status">{message}</p>}
    {secret && <Secret value={secret} clear={() => setSecret('')} />}
    {result.type === 'loading' && <Loading>Loading keys…</Loading>}
    {result.type === 'failed' && <ReadError message={result.message} retry={reload} />}
    {result.type === 'ready' && (result.value.keys.length ? <><ul className="referral-list">
      {page.items.map((key) => <li className="referral-row" key={key.id}>
        <div><strong>{key.scope === 'read-only' ? 'Read-only' : 'Read-write'}</strong> <code className="identifier">{key.id}</code>
          <p>{key.revokedAt ? 'Revoked' : key.expiresAt && Date.parse(key.expiresAt) <= Date.now() ? 'Expired' : 'Active'} · {key.expiresAt
            ? `Expires ${formatInstant(key.expiresAt, timezone)}` : 'No expiry'}</p>
          <a href={`#/audit?type=partner_key&id=${encodeURIComponent(key.id)}`}>Key history</a></div>
        {!key.revokedAt && <button type="button" className="danger" disabled={busy} onClick={() => {
          if (window.confirm('Revoke this key and end its partner access?')) {
            void run(async (signal) => { await api.revokeKey(key.id, signal); }, 'Partner key revoked.');
          }
        }}>Revoke</button>}
      </li>)}
    </ul>
    <Pagination label="Partner API key pages" {...page.controls} />
    </> : <p className="notice empty-state">No partner API keys.</p>)}
  </section>;
}

function Secret({ value, clear }: { value: string; clear: () => void }) {
  return <div className="notice">
    <label>New secret (shown once)<input readOnly value={value} onFocus={(event) => event.target.select()} /></label>
    <button className="secondary" type="button" onClick={clear}>Hide secret</button>
  </div>;
}

function Webhooks({ api, timezone }: { api: Api; timezone?: string }) {
  const { result, reload } = useResource(api.listWebhooks);
  const page = useClientPagination(result.type === 'ready' ? result.value.webhooks : []);
  const [edit, setEdit] = useState<Webhook | 'new'>();
  const [history, setHistory] = useState<string>();
  const [message, setMessage] = useState('');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useFormRequest();
  async function run(action: (signal: AbortSignal) => Promise<string>) {
    setBusy(true); setError(''); setSecret(''); setMessage('');
    const signal = request();
    try { const text = await action(signal); if (!signal.aborted) { setMessage(text); reload(); } }
    catch (failure) { if (!signal.aborted) setError(errorMessage(failure)); }
    finally { if (!signal.aborted) setBusy(false); }
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const url = String(data.get('url')).trim();
    const events = data.getAll('events') as WebhookEvent[];
    if (!events.length) { setError('Select at least one event.'); return; }
    await run(async (signal) => {
      if (edit && edit !== 'new') await api.updateWebhook(edit.id, { url, events }, signal);
      else {
        const created = await api.createWebhook({ url, events }, signal);
        if (!signal.aborted) setSecret(created.signingSecret);
      }
      if (!signal.aborted) setEdit(undefined);
      return 'Webhook saved.';
    });
  }
  return <section className="panel form-stack">
    <div className="section-title"><h2>Webhooks</h2><button disabled={busy} onClick={() => setEdit('new')}>Add webhook</button></div>
    {edit && <form className="form-stack compact-form" key={edit === 'new' ? 'new' : edit.id} onSubmit={(event) => void save(event)}>
      <label>HTTPS destination<input required type="url" name="url" maxLength={2048} defaultValue={edit === 'new' ? '' : edit.url} /></label>
      <fieldset><legend>Events</legend>{webhookEvents.map((event) => <label className="check-row" key={event}>
        <input type="checkbox" name="events" value={event} defaultChecked={edit !== 'new' && edit.events.includes(event)} /> {event}
      </label>)}</fieldset>
      <div className="admin-actions"><button disabled={busy}>Save webhook</button><button className="secondary"
        type="button" onClick={() => setEdit(undefined)}>Cancel</button></div>
    </form>}
    {error && <p role="alert" className="notice error">{error}</p>}
    {message && <p role="status" className="notice success">{message}</p>}
    {secret && <Secret value={secret} clear={() => setSecret('')} />}
    {result.type === 'loading' && <Loading>Loading webhooks…</Loading>}
    {result.type === 'failed' && <ReadError message={result.message} retry={reload} />}
    {result.type === 'ready' && (result.value.webhooks.length ? <><ul className="rule-list">
      {page.items.map((hook) => <li key={hook.id}>
        <strong className="identifier">{hook.url}</strong><p>{hook.active ? 'Active' : 'Inactive'} · {hook.events.join(', ')}</p>
        <div className="admin-actions">
          <button className="secondary" disabled={busy} onClick={() => setEdit(hook)}>Edit webhook</button>
          <button className={hook.active ? 'danger' : 'secondary'} disabled={busy} onClick={() => {
            if (hook.active && !window.confirm('Deactivate this webhook and skip queued deliveries?')) return;
            void run(async (signal) => {
              await api.updateWebhook(hook.id, { active: !hook.active }, signal);
              return hook.active ? 'Webhook deactivated.' : 'Webhook activated.';
            });
          }}>{hook.active ? 'Deactivate' : 'Activate'}</button>
          <button className="secondary" disabled={busy} onClick={() => {
            if (!window.confirm('Issue a replacement signing secret with a five-minute activation delay?')) return;
            void run(async (signal) => {
              const rotation = await api.rotateWebhook(hook.id, signal);
              if (!signal.aborted) setSecret(rotation.signingSecret);
              return `New signing secret activates at ${formatInstant(rotation.activatesAt, timezone)}.`;
            });
          }}>Rotate secret</button>
          <button className="secondary" onClick={() => setHistory(history === hook.id ? undefined : hook.id)}>Delivery history</button>
        </div>
        {history === hook.id && <Deliveries api={api} id={hook.id} timezone={timezone} />}
      </li>)}
    </ul>
    <Pagination label="Webhook pages" {...page.controls} />
    </> : <p className="notice empty-state">No webhook destinations.</p>)}
  </section>;
}

function Deliveries({ api, id, timezone }: { api: Api; id: string; timezone?: string }) {
  const load = useCallback((signal: AbortSignal) => api.webhookDeliveries(id, signal), [api, id]);
  const { result, reload } = useResource(load);
  const page = useClientPagination(result.type === 'ready' ? result.value.items : []);
  if (result.type === 'loading') return <Loading>Loading deliveries…</Loading>;
  if (result.type === 'failed') return <ReadError message={result.message} retry={reload} />;
  return <div><button className="secondary" onClick={reload}>Refresh deliveries</button>
    {result.value.items.length ? <><DataTable label="Webhook deliveries" columns={['Created', 'Event', 'Status', 'Attempts', 'Response']}>
      {page.items.map((item) => <tr key={item.id}>
        <td><Timestamp value={item.createdAt} timezone={timezone} /></td>
        <th scope="row">{item.type}</th>
        <td>{label(item.status)}</td>
        <td>{item.attempts}</td>
        <td>{item.lastHttpStatus ? `HTTP ${item.lastHttpStatus}` : '—'}</td>
      </tr>)}
    </DataTable>
    <Pagination label="Webhook delivery pages" recordLabel="recent results" {...page.controls} />
    </> : <p>No deliveries yet.</p>}
  </div>;
}
