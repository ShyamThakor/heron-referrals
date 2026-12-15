import { DataTable } from '../components/DataTable';
import { PageHeader } from '../components/PageHeader';
import { Pagination } from '../components/Pagination';
import { useClientPagination } from '../app/pagination';
import { FormModal } from '../components/FormModal';
import { useCallback, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { Api, ReferralListFilters } from '../app/api';
import type { Report } from '../app/admin-types';
import { receivedDateBounds } from '../app/referral-dates';
import { formatDate, formatInstant, formatMonth, label } from '../app/format';
import { useResource } from '../app/resource';
import { useLiveRefresh } from '../app/live';
import { Loading, ReadError } from '../components/ReadState';

const reports: {
  name: string;
  title: string;
  description: string;
  headers: string[];
  rows: (report: Report) => (string | number)[][];
}[] = [
  {
    name: 'Urgent attendance outcomes',
    title: 'Urgent referrals by received month',
    description: 'See how many urgent referrals were seen on time, missed the deadline, are pending, or have unavailable timing.',
    headers: ['Month', 'Seen on time', 'Missed deadline', 'Pending', 'Timing unavailable'],
    rows: (report) => report.months.map((row) => [formatMonth(row.month), row.urgentOnTime, row.urgentMissed, row.urgentPending, row.urgentUnknown]),
  },
  {
    name: 'Referral volume by specialty',
    title: 'Referrals received by specialty',
    description: 'Review how many referrals each specialty received each month.',
    headers: ['Month', 'Specialty', 'Received'],
    rows: (report) => report.volume.map((row) => [formatMonth(row.month), label(row.specialty), row.received]),
  },
  {
    name: 'Average booking time',
    title: 'Time from receipt to first booking',
    description: 'Compare the average elapsed calendar days from referral receipt to first booking by specialty.',
    headers: ['Specialty', 'Booked', 'Average calendar days'],
    rows: (report) => report.booking.map((row) => [label(row.specialty), row.booked, row.averageDays?.toFixed(2) ?? '—']),
  },
];

const defaultDates = { from: '', through: '' };

export function ReportsPage({ api }: { api: Api }) {
  const timezone = useResource(api.getOrganisationTimezone);
  const [draftDates, setDraftDates] = useState(defaultDates);
  const [appliedDates, setAppliedDates] = useState<typeof defaultDates>();
  const [datesOpen, setDatesOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const [filters, setFilters] = useState<ReferralListFilters>({});
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(0);
  const tabId = useId();
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const load = useCallback((signal: AbortSignal) => api.getReport(filters, signal), [api, filters]);
  const { result, reload, refresh } = useResource(load);
  useLiveRefresh(refresh);
  function closeDates() {
    dialog.current?.close();
    setDatesOpen(false);
  }
  function apply(event: FormEvent) {
    event.preventDefault();
    const { from, through } = draftDates;
    try {
      if (!from || !through) throw new Error('Choose both dates.');
      setFilters(receivedDateBounds(from, through, timezone.result.type === 'ready' ? timezone.result.value : undefined));
      setAppliedDates(draftDates);
      closeDates();
    } catch (failure) { setError((failure as Error).message); }
  }
  function moveTab(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number;
    switch (event.key) {
      case 'ArrowLeft': next = (index + reports.length - 1) % reports.length; break;
      case 'ArrowRight': next = (index + 1) % reports.length; break;
      case 'Home': next = 0; break;
      case 'End': next = reports.length - 1; break;
      default: return;
    }
    event.preventDefault();
    setSelected(next);
    tabs.current[next]?.focus();
  }
  return <>
    <PageHeader title="Referral reports" description="Review attendance, referral volume, and booking times for a received date range." />
    {datesOpen && <FormModal dialog={dialog} title="Apply Dates" saving={false} onDismiss={closeDates} onSubmit={apply}
      footer={<div className="page-controls">
        <button type="button" className="secondary" onClick={closeDates}>Cancel</button>
        <button type="submit" disabled={timezone.result.type !== 'ready'}>Apply Dates</button>
      </div>}>
      <label>Start date<input type="date" value={draftDates.from}
        onChange={(event) => setDraftDates({ ...draftDates, from: event.target.value })} /></label>
      <label>End date<input type="date" value={draftDates.through}
        onChange={(event) => setDraftDates({ ...draftDates, through: event.target.value })} /></label>
      {timezone.result.type === 'loading' && <Loading>Loading organisation timezone…</Loading>}
      {timezone.result.type === 'failed' && <ReadError message="Could not load the organisation timezone." retry={timezone.reload} />}
      {error && <p role="alert" className="notice error">{error}</p>}
    </FormModal>}
    <div className="report-tabs">
      <div className="report-toolbar">
        <div className="report-tab-list" role="tablist" aria-label="Referral reports">
          {reports.map(({ name }, index) => <button key={name} type="button" role="tab"
            id={`${tabId}-tab-${index}`} aria-controls={`${tabId}-panel-${index}`}
            aria-selected={selected === index} tabIndex={selected === index ? 0 : -1}
            ref={(element) => { tabs.current[index] = element; }}
            onClick={() => setSelected(index)} onKeyDown={(event) => moveTab(event, index)}>{name}</button>)}
        </div>
        <div className="page-controls">
          <button type="button" className="secondary" aria-haspopup="dialog" onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            setDraftDates(appliedDates ?? defaultDates);
            setError('');
            setDatesOpen(true);
          }}>Apply Dates</button>
          {appliedDates && <>
            <span className="report-date-range"><time dateTime={appliedDates.from}>{formatDate(appliedDates.from)}</time>
              {' to '}<time dateTime={appliedDates.through}>{formatDate(appliedDates.through)}</time></span>
            <button type="button" className="secondary" onClick={() => {
              setAppliedDates(undefined);
              setFilters({});
            }}>Reset dates</button>
          </>}
        </div>
      </div>
      {reports.map((report, index) => <section key={report.name} className="panel report-panel" role="tabpanel"
        id={`${tabId}-panel-${index}`} aria-labelledby={`${tabId}-tab-${index}`}
        hidden={selected !== index} tabIndex={0}>
        {selected === index && <>
          <h2>{report.title}</h2>
          <p className="report-description">{report.description}</p>
          {result.type === 'loading' && <Loading>Loading referral reports…</Loading>}
          {result.type === 'failed' && <ReadError message={result.message} retry={reload} />}
          {result.type === 'ready' && <>
            <p className="report-period">{formatInstant(result.value.receivedFrom, result.value.timezone)} to {formatInstant(result.value.receivedTo, result.value.timezone)} (end excluded).</p>
            {!result.value.volume.length && <p role="status" className="notice empty-state">No referrals received in this period.</p>}
            <ReportTable title={report.title} headers={report.headers} rows={report.rows(result.value)}
              period={`${result.value.receivedFrom}/${result.value.receivedTo}`} />
          </>}
        </>}
      </section>)}
    </div>
  </>;
}

function ReportTable({ title, headers, rows, period }: {
  title: string; headers: string[]; rows: (string | number)[][]; period: string;
}) {
  const page = useClientPagination(rows, period);
  return rows.length ? <>
    <DataTable label={title} columns={headers}>
      {page.items.map((row, index) => <tr key={index}>
        <th scope="row">{row[0]}</th>
        {row.slice(1).map((value, column) => <td key={column}>{value}</td>)}
      </tr>)}
    </DataTable>
    <Pagination label={title + ' pages'} {...page.controls} />
  </> : <p className="notice empty-state">No data for this report.</p>;
}
