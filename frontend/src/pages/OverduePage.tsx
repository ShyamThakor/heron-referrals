import { useCallback, useState } from 'react';
import type { Api } from '../app/api';
import { formatInstant, label } from '../app/format';
import { useResource } from '../app/resource';
import { Loading, ReadError } from '../components/ReadState';

function OverdueList({ api, cursors, timezone, previous, next }: {
  api: Api; cursors: (string | null)[]; timezone: string; previous: () => void; next: (cursor: string) => void;
}) {
  const cursor = cursors[cursors.length - 1];
  const load = useCallback((signal: AbortSignal) => api.getOverdue(cursor, signal), [api, cursor]);
  const { result, reload } = useResource(load);

  return <>
    <div className="section-title">
      <h2>Urgent referrals past the deadline</h2>
      <button className="secondary" type="button" onClick={reload} disabled={result.type === 'loading'}>Refresh</button>
    </div>
    {result.type === 'loading' && <Loading>Loading overdue referrals…</Loading>}
    {result.type === 'failed' && <ReadError message={result.message} retry={reload} />}
    {result.type === 'ready' && (result.value.referrals.length
      ? <ul className="referral-list" aria-label="Overdue referrals">
        {result.value.referrals.map((item) => <li className="referral-row" key={item.id}>
          <div>
            <a className="identifier" href={`#/booking/${encodeURIComponent(item.id)}`}>{item.id}</a>
            <p>{label(item.status)} · Deadline {formatInstant(item.urgentDeadlineAt, timezone)}</p>
          </div>
          <span className="badge warning">Overdue</span>
        </li>)}
      </ul>
      : <p className="notice" role="status">{cursor ? 'No more overdue referrals.' : 'No overdue referrals.'}</p>)}
    <div className="page-controls">
      {cursors.length > 1 && <button className="secondary" onClick={previous}>Previous page</button>}
      {result.type === 'ready' && result.value.nextCursor &&
        <button className="secondary" onClick={() => next(result.value.nextCursor!)}>Next page</button>}
    </div>
  </>;
}

export function OverduePage({ api, timezone }: { api: Api; timezone: string }) {
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  return <>
    <h1>Overdue referrals</h1>
    <section className="panel">
      <OverdueList key={cursors[cursors.length - 1] ?? 'first'} api={api} timezone={timezone} cursors={cursors}
        previous={() => setCursors((current) => current.slice(0, -1))}
        next={(cursor) => setCursors((current) => [...current, cursor])} />
    </section>
  </>;
}
