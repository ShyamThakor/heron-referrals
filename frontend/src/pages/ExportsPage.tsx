import { Timestamp } from '../components/Timestamp';
import { DataTable } from '../components/DataTable';
import { Pagination } from '../components/Pagination';
import { useClientPagination } from '../app/pagination';
import { PageHeader } from '../components/PageHeader';
import { useCallback, useEffect, useState } from 'react';
import { errorMessage, type Api } from '../app/api';
import { label } from '../app/format';
import { useFormRequest, useResource } from '../app/resource';
import { Loading, ReadError } from '../components/ReadState';

export function ExportsPage({ api, timezone }: { api: Api; timezone?: string }) {
  const load = useCallback((signal: AbortSignal) => api.listExports(signal), [api]);
  const { result, reload, refresh } = useResource(load);
  const [error, setError] = useState('');
  const [download, setDownload] = useState('');
  const request = useFormRequest();
  const page = useClientPagination(result.type === 'ready' ? result.value.exports : []);
  const pending = result.type === 'ready' && result.value.exports.some((job) => ['pending', 'processing'].includes(job.status));
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(refresh, 3000);
    return () => window.clearTimeout(timer);
  }, [pending, result, refresh]);

  async function save(id: string) {
    setError('');
    setDownload(id);
    const signal = request();
    try {
      const data = await api.downloadExport(id, signal);
      if (signal.aborted) return;
      const url = URL.createObjectURL(data);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'heron-referrals.csv';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (failure) {
      if (!signal.aborted) setError(errorMessage(failure));
    } finally {
      if (!signal.aborted) setDownload('');
    }
  }

  return <>
    <PageHeader title="CSV exports" description="Export the current filters from the referral list. Files are available for 24 hours from the request.">
      <a className="button secondary" href="#/referrals">Open referrals</a>
    </PageHeader>
    <section className="panel" aria-labelledby="exports-heading">
      <h2 id="exports-heading">Export requests</h2>
      {error && <p className="notice error" role="alert">{error}</p>}
      {result.type === 'loading' && <Loading>Loading exports…</Loading>}
      {result.type === 'failed' && <ReadError message={result.message} retry={reload} />}
      {result.type === 'ready' && (result.value.exports.length ? <><DataTable label="Export history" columns={['Created', 'Status', 'Referrals', 'Expires', 'Actions']}>
        {page.items.map((job) => <tr key={job.id}>
          <th scope="row"><Timestamp value={job.createdAt} timezone={timezone} /></th>
          <td><span role="status" className={`badge ${job.status === 'ready' ? 'positive' : job.status === 'failed' ? 'rejected' : job.status === 'expired' ? 'neutral' : 'pending'}`}>{label(job.status)}</span>
            {job.status === 'failed' && <span className="referral-cell-note">Try a smaller date range or request the export again.</span>}
          </td>
          <td>{job.rowCount?.toLocaleString() ?? '—'}</td>
          <td><Timestamp value={job.expiresAt} timezone={timezone} /></td>
          <td>{job.status === 'ready' ? <button className="secondary" onClick={() => void save(job.id)} disabled={Boolean(download)}>
            {download === job.id ? 'Downloading…' : 'Download CSV'}
          </button> : '—'}</td>
        </tr>)}
      </DataTable>
      <Pagination label="CSV export pages" recordLabel="recent results" {...page.controls} />
      </> : <p className="notice empty-state">No CSV exports yet.</p>)}
    </section>
  </>;
}
