import { PageHeader } from '../components/PageHeader';
import { Icon } from '../components/Icon';
import { useLivePage, useLiveRefresh } from '../app/live';
import { useCallback, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { errorMessage, type Api, type ReferralListFilters, type ReferralListSort, type Role } from '../app/api';
import { label, referralIdPattern } from '../app/format';
import { receivedDateBounds } from '../app/referral-dates';
import { useFormRequest, useResource } from '../app/resource';
import { Loading, ReadError } from '../components/ReadState';
import { ReferralTable } from '../components/ReferralTable';
import { Pagination } from '../components/Pagination';
import { PAGE_SIZES, type PageSize } from '../app/pagination';
import { BookingTable } from '../components/BookingTable';

const STATUSES = ['received', 'awaiting_triage', 'on_hold', 'rejected', 'triaged', 'booked', 'seen'];
const SPECIALTIES = ['cardiology', 'dermatology', 'orthopaedics', 'neurology', 'gastroenterology', 'other'];
const URGENCIES = ['routine', 'soon', 'urgent'];
const BOOKING_STATUSES = [
  { name: 'All', status: '' }, { name: 'Ready to Book', status: 'triaged' }, { name: 'Booked', status: 'booked' },
];
const BOOKING_COUNTS = [BOOKING_STATUSES[1], BOOKING_STATUSES[2], { name: 'On Hold', status: 'on_hold' }];
const DEFAULT_SORT: ReferralListSort = { sort: 'receivedAt', direction: 'desc' };

const EMPTY_DRAFT = {
  status: '', specialty: '', urgency: '', clinicianId: '', clinicianScope: 'current',
  receivedFrom: '', receivedThrough: '',
};

function FilterSelect({ title, choices, value, change }: {
  title: string; choices: string[]; value: string; change: (value: string) => void;
}) {
  return <label>{title}
    <select value={value} onChange={(event) => change(event.target.value)}>
      <option value="">All</option>
      {choices.map((value) => <option key={value} value={value}>{label(value)}</option>)}
    </select>
  </label>;
}

function ResultPage({ api, filters, sort, cursor, page, timezone, canBook, next, previous, first, bookingControls, pageSize, resize }: {
  api: Api; filters: ReferralListFilters; sort: ReferralListSort; cursor: string | null; page: number;
  timezone?: string; canBook: boolean; next: (cursor: string) => void; previous: () => void; first: () => void;
  bookingControls?: ReactNode; pageSize: PageSize; resize: (size: PageSize) => void;
}) {
  const load = useCallback((signal: AbortSignal) => api.listReferrals(filters, sort, cursor, signal, pageSize), [api, filters, sort, cursor, pageSize]);
  const { result, reload, refresh } = useResource(load);
  useLiveRefresh(refresh);
  const ids = useMemo(() => result.type === 'ready' ? result.value.referrals.map(({ id }) => id) : [], [result]);
  useLivePage(ids);
  const pending = result.type === 'loading';
  const nextCursor = result.type === 'ready' ? result.value.nextCursor : null;
  const filtered = Object.values(filters).some(Boolean);
  const results = (
    <>
      {pending && <Loading>Loading referrals…</Loading>}
      {result.type === 'failed' && <ReadError message={result.message} retry={reload} />}
      {result.type === 'ready' && (result.value.referrals.length
        ? bookingControls
          ? <BookingTable referrals={result.value.referrals} timezone={timezone} />
          : <ReferralTable referrals={result.value.referrals} sort={sort} timezone={timezone} canBook={canBook} />
        : <p className="notice empty-state" role="status">{page > 1 ? 'No referrals on this page.' : filtered ? 'No referrals match these filters.' : 'No referrals yet.'}</p>)}
      <Pagination label={bookingControls ? 'Booking pages' : 'Referral pages'} page={page} pageSize={pageSize}
        count={result.type === 'ready' ? result.value.referrals.length : undefined}
        pending={pending} hasPrevious={page > 1} hasNext={Boolean(nextCursor)}
        previous={previous} next={() => { if (nextCursor) next(nextCursor); }} resize={resize} />
      {page > 1 && (result.type === 'failed' || (result.type === 'ready' && !result.value.referrals.length)) &&
        <div className="page-controls"><button className="secondary" type="button" onClick={first}>Back to first page</button></div>}
    </>
  );
  if (!bookingControls) return results;
  return <>
    <section className="booking-summary-counts" aria-label="Booking status on this page">
      <p className="field-help">On this page</p>
      <dl>
        {BOOKING_COUNTS.map(({ name, status }) => <div className="panel" key={status}>
          <dt>{name}</dt>
          <dd>{result.type === 'ready' ? result.value.referrals.filter((referral) => referral.status === status).length : '—'}</dd>
        </div>)}
      </dl>
    </section>
    <section className="panel referral-results booking-results" aria-labelledby="results-heading">
      {bookingControls}
      {results}
    </section>
  </>;
}

function ReferralListing({ api, role, organisationTimezone, settingsNotice, bookingSearch }: {
  api: Api; role: Role; organisationTimezone?: string; settingsNotice?: ReactNode; bookingSearch?: ReactNode;
}) {
  const canSchedule = role === 'admin' || role === 'coordinator';
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [appliedDraft, setAppliedDraft] = useState(EMPTY_DRAFT);
  const [filters, setFilters] = useState<ReferralListFilters>({});
  const [sort, setSort] = useState(DEFAULT_SORT);
  const [pageSize, setPageSize] = useState<PageSize>(PAGE_SIZES[0]);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const drawer = useRef<HTMLDialogElement>(null);
  const nextBookingFocus = useRef<string | undefined>(undefined);
  const bookingFilterButton = useRef<HTMLButtonElement>(null);
  const drawerId = useId();
  const headingId = useId();
  const timezoneHelpId = useId();
  const exportRequest = useFormRequest();
  async function exportCsv() {
    setExporting(true);
    setExportError('');
    const signal = exportRequest();
    try {
      await api.requestExport(filters, sort, signal);
      if (!signal.aborted) window.location.hash = '/csv-exports';
    } catch (failure) {
      if (!signal.aborted) setExportError(errorMessage(failure));
    } finally {
      if (!signal.aborted) setExporting(false);
    }
  }
  const datesAvailable = Boolean(organisationTimezone);
  const dirty = (Object.keys(draft) as (keyof typeof draft)[]).some((field) => draft[field] !== appliedDraft[field]);
  const filtered = Object.values(filters).some(Boolean);
  function selectBookingStatus(status: string) {
    if ((filters.status ?? '') === status) return;
    nextBookingFocus.current = status;
    setDraft((current) => ({ ...current, status }));
    setAppliedDraft((current) => ({ ...current, status }));
    setFilters((current) => ({ ...current, status: status || undefined }));
    first();
  }

  function change(field: keyof typeof draft, value: string) {
    setDraft((current) => ({ ...current, [field]: value }));
  }

  function first() {
    setCursors([null]);
    setRevision((value) => value + 1);
  }

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const clinicianId = canSchedule ? draft.clinicianId.trim().toLowerCase() : '';
    if (clinicianId && !referralIdPattern.test(clinicianId)) {
      setError('Enter a valid clinician ID.');
      return;
    }
    try {
      const bounds = receivedDateBounds(draft.receivedFrom, draft.receivedThrough, organisationTimezone);
      setFilters({
        status: draft.status || undefined,
        clinicianId: clinicianId || undefined,
        clinicianScope: clinicianId ? draft.clinicianScope === 'participated' ? 'participated' : 'current' : undefined,
        specialty: draft.specialty || undefined,
        urgency: draft.urgency || undefined,
        ...bounds,
      });
      setAppliedDraft(draft);
      setError('');
      first();
      drawer.current?.close();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Check your date range.');
    }
  }

  function clear() {
    setDraft(EMPTY_DRAFT);
    setAppliedDraft(EMPTY_DRAFT);
    setFilters({});
    setError('');
    first();
  }

  const cursor = cursors[cursors.length - 1];
  const page = cursors.length;
  const filterTrigger = <button ref={bookingSearch ? bookingFilterButton : undefined}
    type="button" className="secondary" aria-haspopup="dialog" aria-controls={drawerId}
    onClick={(event) => {
      event.currentTarget.focus({ preventScroll: true });
      drawer.current?.showModal();
    }}><Icon name="rules" />Filters</button>;
  const draftNotice = dirty && <p className="field-help referral-draft-notice" role="status">
    Unapplied changes. Results still use the last applied filters.
  </p>;
  const referralControls = <>
    <div className="section-title">
      <h2 id="results-heading">{filtered ? 'Filtered referrals' : 'Referral results'}</h2>
      <div className="referral-sort-controls">
        <label>Sort by<select value={sort.sort} onChange={(event) => {
          setSort({ ...sort, sort: event.target.value === 'updatedAt' ? 'updatedAt' : 'receivedAt' });
          first();
        }}>
          <option value="receivedAt">Received date</option>
          <option value="updatedAt">Last updated</option>
        </select></label>
        <label>Direction<select value={sort.direction} onChange={(event) => {
          setSort({ ...sort, direction: event.target.value === 'asc' ? 'asc' : 'desc' });
          first();
        }}>
          <option value="desc">Newest first</option>
          <option value="asc">Oldest first</option>
        </select></label>
        {filterTrigger}
        {role === 'admin' && <button type="button" className="secondary" disabled={exporting || dirty} onClick={() => void exportCsv()}>
          {exporting ? 'Requesting export…' : 'Export CSV'}
        </button>}
      </div>
    </div>
    {canSchedule && <div className="booking-status-tabs" role="group" aria-label="Filter referral workflow">
      {[['', 'All'], ['received', 'Received'], ['awaiting_triage', 'Awaiting triage'], ['on_hold', 'On hold']].map(([status, text]) =>
        <button type="button" key={status} className="secondary" aria-pressed={(filters.status ?? '') === status}
          onClick={() => selectBookingStatus(status)}>{text}</button>)}
    </div>}
    {draftNotice}
    {exportError && <p role="alert" className="notice error">{exportError}</p>}
  </>;
  const bookingControls = bookingSearch && <>
    <div className="booking-toolbar">
      <h2 id="results-heading">Booking queue</h2>
      {bookingSearch}
      {filterTrigger}
    </div>
    <div className="booking-status-tabs" role="group" aria-label="Filter by booking status">
      {BOOKING_STATUSES.map(({ status, name }) => <button key={name} className="secondary" type="button"
        ref={(button) => {
          if (button && nextBookingFocus.current === status) {
            button.focus({ preventScroll: true });
            nextBookingFocus.current = undefined;
          }
        }}
        aria-pressed={(filters.status ?? '') === status} onClick={() => selectBookingStatus(status)}>{name}</button>)}
    </div>
    {filters.status && !BOOKING_STATUSES.some(({ status }) => status === filters.status) &&
      <p className="field-help">Status filter · {label(filters.status)}</p>}
    {draftNotice}
  </>;
  const results = <ResultPage key={`${revision}:${page}`} api={api} filters={filters} sort={sort} cursor={cursor} page={page}
    timezone={organisationTimezone}
    canBook={canSchedule} first={first} bookingControls={bookingControls} pageSize={pageSize}
    resize={(size) => { setPageSize(size); first(); }}
    next={(nextCursor) => setCursors((current) => [...current, nextCursor])}
    previous={() => setCursors((current) => current.slice(0, -1))} />;

  return <>
    {bookingSearch ? <PageHeader title="Referral Booking" description="Manage appointments for accepted referrals." />
      : <PageHeader title="Referrals">
        {canSchedule && <a className="button" href="#/referrals/new">New referral</a>}
      </PageHeader>}
    <dialog ref={drawer} id={drawerId} className="referral-filter-drawer" aria-labelledby={headingId}
      onClose={() => bookingFilterButton.current?.focus({ preventScroll: true })}
      onClick={(event) => { if (event.target === event.currentTarget) event.currentTarget.close(); }}>
      <form onSubmit={apply} className="filter-drawer-form">
        <header className="filter-drawer-header">
          <h2 id={headingId}>Filters</h2>
          <button type="button" className="secondary icon-button" aria-label="Close filters"
            onClick={() => drawer.current?.close()}><Icon name="close" /></button>
        </header>
        <div className="form-stack filter-drawer-fields">
          <FilterSelect value={draft.status} change={(value) => change('status', value)} title="Status" choices={STATUSES} />
          <FilterSelect value={draft.specialty} change={(value) => change('specialty', value)} title="Specialty" choices={SPECIALTIES} />
          <FilterSelect value={draft.urgency} change={(value) => change('urgency', value)} title="Urgency" choices={URGENCIES} />
          {canSchedule && <>
            <label>Clinician ID<input value={draft.clinicianId} onChange={(event) => change('clinicianId', event.target.value)} spellCheck={false} autoComplete="off" /></label>
            <label>Clinician scope<select value={draft.clinicianScope} onChange={(event) => change('clinicianScope', event.target.value)}>
              <option value="current">Waiting for decision</option>
              <option value="participated">Previously triaged</option>
            </select></label>
          </>}
          <label>Received from<input type="date" value={draft.receivedFrom} onChange={(event) => change('receivedFrom', event.target.value)} min="1000-01-01" max="9999-12-31" disabled={!datesAvailable} aria-describedby={organisationTimezone ? timezoneHelpId : undefined} /></label>
          <label>Received through<input type="date" value={draft.receivedThrough} onChange={(event) => change('receivedThrough', event.target.value)} min="1000-01-01" max="9999-12-31" disabled={!datesAvailable} aria-describedby={organisationTimezone ? timezoneHelpId : undefined} /></label>
          {organisationTimezone && <p id={timezoneHelpId} className="field-help">Received dates use {organisationTimezone}.</p>}
          {settingsNotice}
          <p className="field-help" role="status">{dirty ? 'Unapplied changes. Results still use the last applied filters.' : 'Results use the selected filters.'}</p>
        </div>
        <footer className="filter-drawer-footer">
          {error && <p className="notice error" role="alert">{error}</p>}
          <div className="page-controls">
            <button type="button" className="secondary" onClick={clear}>Clear filters</button>
            <button type="submit">Apply filters</button>
          </div>
        </footer>
      </form>
    </dialog>
    {bookingSearch ? results : <section className="panel referral-results" aria-labelledby="results-heading">
      {referralControls}
      {results}
    </section>}
  </>;
}


export function ReferralListPage({ api, role, bookingSearch }: {
  api: Api; role: Role; bookingSearch?: ReactNode;
}) {
  const { result, reload } = useResource(api.getOrganisationTimezone);
  return <ReferralListing api={api} role={role} bookingSearch={bookingSearch}
    organisationTimezone={result.type === 'ready' ? result.value : undefined}
    settingsNotice={result.type === 'failed'
      ? <ReadError message="Could not load the organisation timezone. Retry to enable date filters and display timestamps." retry={reload} />
      : result.type === 'loading' ? <Loading>Loading organisation timezone…</Loading> : undefined} />;
}
