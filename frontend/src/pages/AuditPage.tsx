import { Timestamp } from '../components/Timestamp';
import { DataTable } from '../components/DataTable';
import { PageHeader } from '../components/PageHeader';
import { useCallback, useState, type FormEvent } from 'react';
import type { Api, User } from '../app/api';
import { formatAuditDetails, referralIdPattern } from '../app/format';
import { useResource } from '../app/resource';
import { Pagination } from '../components/Pagination';
import { PAGE_SIZES, type PageSize } from '../app/pagination';
import { Loading, ReadError } from '../components/ReadState';

const ENTITIES = { referral: 'Referral', patient: 'Patient', triage_rule: 'Triage rule', partner_key: 'API key',
  user: 'Staff user', organisation: 'Organisation settings', webhook: 'Webhook', csv_export: 'CSV export' };

export function AuditPage({ api, user, timezone, search: initialSearch }: { api: Api; user: User; timezone?: string; search?: string }) {
  const params = new URLSearchParams(initialSearch);
  const requestedType = params.get('type') ?? 'referral';
  const initialType = Object.hasOwn(ENTITIES, requestedType) ? requestedType : 'referral';
  const initialId = (initialType === 'organisation' ? user.organisationId : params.get('id')) ?? '';
  const [type, setType] = useState(initialType);
  const [id, setId] = useState(initialId);
  const [query, setQuery] = useState(() => referralIdPattern.test(initialId)
    ? { type: initialType, id: initialId.toLowerCase() } : undefined);
  const [error, setError] = useState('');
  function search(event: FormEvent) {
    event.preventDefault();
    const entityId = type === 'organisation' ? user.organisationId : id.trim();
    if (!entityId || !referralIdPattern.test(entityId)) { setError('Enter a valid record ID.'); return; }
    setError('');
    setQuery({ type, id: entityId.toLowerCase() });
  }
  return <>
    <PageHeader title="Audit history" />
    <form className="panel form-stack compact-form" onSubmit={search}>
      <div className="filters">
        <label>Record type<select value={type} onChange={(event) => setType(event.target.value)}>
          {Object.entries(ENTITIES).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select></label>
        {type !== 'organisation' && <label>Record ID<input spellCheck={false} required value={id} onChange={(event) => setId(event.target.value)} /></label>}
      </div>
      {error && <p role="alert" className="notice error">{error}</p>}
      <button>View history</button>
    </form>
    {query && <AuditResults key={query.type + query.id} api={api} timezone={timezone} query={query} />}
  </>;
}

function AuditResults({ api, timezone, query }: { api: Api; timezone?: string; query: { type: string; id: string } }) {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<PageSize>(PAGE_SIZES[0]);
  const load = useCallback((signal: AbortSignal) => api.auditHistory(query.type, query.id, page, signal, pageSize), [api, query, page, pageSize]);
  const { result, reload } = useResource(load);
  const entries = result.type === 'ready' ? result.value : undefined;
  return <section className="panel">
    <h2>Recorded actions</h2>
    {result.type === 'loading' && <Loading>Loading audit history…</Loading>}
    {result.type === 'failed' && <ReadError message={result.message} retry={reload} />}
    {entries && (entries.items.length ? <DataTable label="Recorded actions" columns={['Event', 'Date and time', 'Actor', 'Changes']}>
      {entries.items.map((entry) => <tr key={entry.id}>
        <th scope="row">{entry.action.replaceAll('_', ' ').replaceAll('.', ' · ')}</th>
        <td><Timestamp value={entry.createdAt} timezone={timezone} /></td>
        <td>{entry.actorUserId ?? 'System or partner'}</td>
        <td>{Object.keys(entry.details).length > 0 ? <details><summary>Change details</summary>
          <pre>{formatAuditDetails(entry.details, timezone)}</pre></details> : '—'}</td>
      </tr>)}
    </DataTable> : <p className="notice empty-state">No audit entries for this record.</p>)}
    <Pagination label="Audit history pages" page={page} pageSize={pageSize} count={entries?.items.length}
      total={entries?.total} pending={result.type === 'loading'} hasPrevious={page > 1}
      hasNext={Boolean(entries && page * pageSize < entries.total)}
      goToPage={(nextPage) => { reload(); setPage(nextPage); }}
      previous={() => { reload(); setPage(page - 1); }} next={() => { reload(); setPage(page + 1); }}
      resize={(size) => { reload(); setPage(1); setPageSize(size); }} />
  </section>;
}
