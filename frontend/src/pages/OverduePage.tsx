import { Timestamp } from '../components/Timestamp';
import { ReferralStatus } from '../components/ReferralStatus';
import { DataTable } from '../components/DataTable';
import { PageHeader } from '../components/PageHeader';
import { useLiveRefresh } from '../app/live';
import { useCallback } from 'react';
import { Pagination } from '../components/Pagination';
import { useBatchPagination } from '../app/pagination';
import type { Api } from '../app/api';
import { Loading, ReadError } from '../components/ReadState';

function OverdueList({ api, timezone }: { api: Api; timezone?: string }) {
  const load = useCallback(async (cursor: string | null, signal: AbortSignal) => {
    const { referrals, nextCursor } = await api.getOverdue(cursor, signal);
    return { items: referrals, nextCursor };
  }, [api]);
  const { result, reload, refresh, items, controls } = useBatchPagination(load);
  useLiveRefresh(refresh);

  return <>
    <div className="section-title">
      <h2>Urgent referrals past the deadline</h2>
      <button className="secondary" type="button" onClick={reload} disabled={result.type === 'loading'}>Refresh</button>
    </div>
    {result.type === 'loading' && <Loading>Loading overdue referrals…</Loading>}
    {result.type === 'failed' && <ReadError message={result.message} retry={reload} />}
    {result.type === 'ready' && (items.length
      ? <DataTable label="Overdue referrals" columns={['Referral ID', 'Status', 'Deadline']}>
        {items.map((item) => <tr key={item.id}>
          <th scope="row"><a className="identifier" href={`#/booking/${encodeURIComponent(item.id)}`}>{item.id}</a></th>
          <td><ReferralStatus status={item.status} /></td>
          <td><Timestamp value={item.urgentDeadlineAt} timezone={timezone} /></td>
        </tr>)}
      </DataTable>
      : <p className="notice empty-state" role="status">{controls.page > 1 ? 'No more overdue referrals.' : 'No overdue referrals.'}</p>)}
    <Pagination label="Overdue referral pages" {...controls} />
  </>;
}

export function OverduePage({ api, timezone }: { api: Api; timezone?: string }) {
  return <>
    <PageHeader title="Overdue referrals" />
    <section className="panel">
      <OverdueList api={api} timezone={timezone} />
    </section>
  </>;
}
