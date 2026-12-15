import { DataTable } from '../components/DataTable';
import { PageHeader } from '../components/PageHeader';
import { useCallback, useRef, useState, type FormEvent } from 'react';
import { FormModal } from '../components/FormModal';
import { errorMessage, type Api, type Role } from '../app/api';
import type { StaffUser } from '../app/admin-types';
import { isOrganisationTimezone } from '../app/referral-dates';
import { useFormRequest } from '../app/resource';
import { Loading, ReadError } from '../components/ReadState';
import { Pagination } from '../components/Pagination';
import { useBatchPagination } from '../app/pagination';
import { label } from '../app/format';

export function UsersPage({ api, actorId }: { api: Api; actorId: string }) {
  const load = useCallback(async (cursor: string | null, signal: AbortSignal) => {
    const { users, nextCursor } = await api.listUsers(signal, cursor ?? undefined);
    return { items: users, nextCursor };
  }, [api]);
  const { result, reload, items, controls } = useBatchPagination(load);
  const [editing, setEditing] = useState<StaffUser | 'new'>();
  const [success, setSuccess] = useState('');
  const addButton = useRef<HTMLButtonElement>(null);

  function openForm(trigger: HTMLButtonElement, user: StaffUser | 'new') {
    trigger.focus({ preventScroll: true });
    setEditing(user);
    setSuccess('');
  }

  return <>
    <PageHeader title="Staff users"><button ref={addButton} type="button" aria-haspopup="dialog"
      onClick={(event) => openForm(event.currentTarget, 'new')}>Add user</button></PageHeader>
    {success && <p role="status" className="notice success">{success}</p>}
    {editing && <UserForm key={editing === 'new' ? 'new' : editing.id} api={api} user={editing === 'new' ? undefined : editing}
      actorId={actorId} close={() => setEditing(undefined)} saved={() => {
        addButton.current?.focus({ preventScroll: true });
        setEditing(undefined); setSuccess(editing === 'new' ? 'User created.' : 'User updated.'); reload();
      }} />}
    <section className="panel">
      {result.type === 'loading' && <Loading>Loading users…</Loading>}
      {result.type === 'failed' && <ReadError message={result.message} retry={reload} />}
      {result.type === 'ready' && <>
        {items.length ? <DataTable label="Staff accounts" columns={['Name', 'Email', 'Role', 'Status', 'Actions']}>
          {items.map((user) => <tr key={user.id}>
            <th scope="row">{user.name}</th>
            <td>{user.email}</td>
            <td><span className="badge neutral">{label(user.role)}</span></td>
            <td><span className={user.active ? 'badge positive' : 'badge neutral'}>{user.active ? 'Active' : 'Inactive'}</span></td>
            <td><div className="admin-actions"><a href={`#/audit?type=user&id=${encodeURIComponent(user.id)}`}>User history</a>
              <button type="button" className="secondary" aria-haspopup="dialog"
                onClick={(event) => openForm(event.currentTarget, user)} aria-label={`Edit ${user.name}`}>Edit</button>
            </div></td>
          </tr>)}
        </DataTable> : <p className="notice empty-state">No users on this page.</p>}

      </>}
      <Pagination label="Staff user pages" {...controls} />
    </section>
  </>;
}

function UserForm({ api, user, actorId, close, saved }: {
  api: Api; user?: StaffUser; actorId: string; close: () => void; saved: () => void;
}) {
  const [fields, setFields] = useState({
    name: user?.name ?? '', email: user?.email ?? '', timezone: user?.timezone ?? 'UTC',
    role: user?.role ?? 'clinician' as Role, active: user?.active ?? true,
  });
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useFormRequest();
  const self = user?.id === actorId;

  function dismiss() {
    if (submitting.current) return;
    dialog.current?.close();
    close();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting.current) return;
    if (!isOrganisationTimezone(fields.timezone)) {
      setError('Enter an IANA timezone such as Europe/London.');
      return;
    }
    if (user?.active && !fields.active && !window.confirm(`Deactivate ${user.name} and end their access?`)) return;
    submitting.current = true;
    setError('');
    setSaving(true);
    const signal = request();
    try {
      if (user) {
        const changes = Object.fromEntries(Object.entries(fields).filter(([key, value]) =>
          user[key as keyof StaffUser] !== value));
        if (Object.keys(changes).length) await api.updateUser(user.id, changes, signal);
      }
      else {
        const { active: _, ...newUser } = fields;
        await api.createUser({ ...newUser, password }, signal);
      }
      if (!signal.aborted) {
        dialog.current?.close();
        saved();
      }
    } catch (failure) {
      if (!signal.aborted) setError(errorMessage(failure));
    } finally {
      submitting.current = false;
      if (!signal.aborted) setSaving(false);
    }
  }

  return <FormModal dialog={dialog} title={user ? 'Edit staff user' : 'Add staff user'} saving={saving}
    onDismiss={dismiss} onSubmit={(event) => void submit(event)} footer={<>
      {error && <p className="notice error" role="alert">{error}</p>}
      <div className="page-controls">
        <button type="button" className="secondary" disabled={saving} onClick={dismiss}>Cancel</button>
        <button type="submit" disabled={saving}>{saving ? 'Saving…' : user ? 'Save changes' : 'Add user'}</button>
      </div>
    </>}>
    <label>Name<input required maxLength={255} value={fields.name} onChange={(e) => setFields({ ...fields, name: e.target.value })} /></label>
    <label>Email<input required type="email" maxLength={254} value={fields.email} onChange={(e) => setFields({ ...fields, email: e.target.value })} /></label>
    <label>Timezone<input required maxLength={64} value={fields.timezone} onChange={(e) => setFields({ ...fields, timezone: e.target.value })} /></label>
    <label>Role<select disabled={self} value={fields.role} onChange={(e) => setFields({ ...fields, role: e.target.value as Role })}>
      <option value="admin">Admin</option><option value="coordinator">Coordinator</option><option value="clinician">Clinician</option>
    </select></label>
    {user ? <label className="check-row"><input type="checkbox" disabled={self} checked={fields.active}
      onChange={(e) => setFields({ ...fields, active: e.target.checked })} /> Active account</label>
      : <label>Initial password<input required type="password" autoComplete="new-password" minLength={12} maxLength={128}
        value={password} onChange={(e) => setPassword(e.target.value)} /></label>}
    {self && <p className="field-help">Your own role and account status are read-only.</p>}
  </FormModal>;
}
