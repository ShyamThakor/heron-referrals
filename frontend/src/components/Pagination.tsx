import { Fragment } from 'react';
import { Icon } from './Icon';
import { PAGE_SIZES, type PageSize } from '../app/pagination';

export type PaginationProps = {
  label: string;
  page: number;
  pageSize: PageSize;
  count?: number;
  total?: number;
  recordLabel?: string;
  hasPrevious: boolean;
  hasNext: boolean;
  previous: () => void;
  next: () => void;
  resize: (size: PageSize) => void;
  pending?: boolean;
  goToPage?: (page: number) => void;
};

function visiblePages(page: number, lastPage: number) {
  if (lastPage <= 6) return Array.from({ length: lastPage }, (_, index) => index + 1);
  if (page <= 3) return [1, 2, 3, 4, lastPage];
  if (page >= lastPage - 2) return [1, lastPage - 3, lastPage - 2, lastPage - 1, lastPage];
  return [1, page - 1, page, page + 1, lastPage];
}

export function Pagination({
  label, page, pageSize, count, total, recordLabel = 'results', hasPrevious, hasNext, previous, next, resize, pending, goToPage,
}: PaginationProps) {
  const offset = (page - 1) * pageSize;
  const lastPage = total === undefined ? undefined : Math.ceil(total / pageSize);
  const numberedPages = goToPage && lastPage !== undefined ? visiblePages(page, lastPage) : [];
  return (
    <nav className="pagination pagination-controls" aria-label={label} aria-busy={pending || undefined}>
      <div className="pagination-summary">
        {count !== undefined && <span className="pagination-range" role="status">
          {count > 0
            ? `Showing ${(offset + 1).toLocaleString()}–${(offset + count).toLocaleString()}${total === undefined ? '' : ` of ${total.toLocaleString()}`} ${recordLabel}`
            : total ? `No ${recordLabel} on this page` : `Showing 0 ${recordLabel}`}
        </span>}
        <label className="pagination-size">
          <span aria-hidden="true">Rows</span>
          <select aria-label="Rows per page" value={pageSize} onChange={(event) => resize(Number(event.target.value) as PageSize)}>
            {PAGE_SIZES.map((size) => <option key={size} value={size}>{size}</option>)}
          </select>
        </label>
      </div>
      <div className="pagination-navigation">
        <button type="button" className="pagination-arrow" aria-label="Previous"
          disabled={pending || !hasPrevious} onClick={previous}><Icon name="chevronLeft" /></button>
        {numberedPages.length ? numberedPages.map((number, index) => <Fragment key={number}>
          {index > 0 && number - numberedPages[index - 1] > 1 && <span className="pagination-ellipsis" aria-hidden="true">…</span>}
          <button type="button" className="pagination-number" aria-label={`Page ${number}`}
            aria-current={number === page ? 'page' : undefined} disabled={pending}
            onClick={() => { if (number !== page) goToPage?.(number); }}>{number}</button>
        </Fragment>) : total !== 0 && <span className="pagination-current" aria-current="page">
          <span aria-hidden="true">{page}</span>
          <span className="pagination-screen-reader">Page {page}{lastPage !== undefined && ` of ${lastPage}`}</span>
        </span>}
        <button type="button" className="pagination-arrow" aria-label="Next"
          disabled={pending || !hasNext} onClick={next}><Icon name="chevronRight" /></button>
      </div>
    </nav>
  );
}
