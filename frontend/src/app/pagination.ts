import { useCallback, useState } from 'react';
import { useResource } from './resource';

export const PAGE_SIZES = [10, 25, 50] as const;
export type PageSize = typeof PAGE_SIZES[number];

export function useClientPagination<T>(items: readonly T[], resetKey = '') {
  const [pageSize, setPageSize] = useState<PageSize>(PAGE_SIZES[0]);
  const [selection, setSelection] = useState({ key: resetKey, page: 1 });
  // Reset when the result scope changes, including when returning to an earlier filter.
  if (selection.key !== resetKey) setSelection({ key: resetKey, page: 1 });
  const lastPage = Math.max(1, Math.ceil(items.length / pageSize));
  const page = selection.key === resetKey ? Math.min(selection.page, lastPage) : 1;
  const offset = (page - 1) * pageSize;
  const visible = items.slice(offset, offset + pageSize);
  return {
    items: visible,
    controls: {
      page, pageSize, count: visible.length, total: items.length,
      hasPrevious: page > 1, hasNext: page < lastPage,
      goToPage: (nextPage: number) => setSelection({ key: resetKey, page: nextPage }),
      previous: () => setSelection({ key: resetKey, page: page - 1 }),
      next: () => setSelection({ key: resetKey, page: page + 1 }),
      resize: (size: PageSize) => { setPageSize(size); setSelection({ key: resetKey, page: 1 }); },
    },
  };
}

// Staff and overdue endpoints deliver up to 100 rows per cursor. All UI sizes
// divide that batch evenly, so a logical page never needs two server requests.
const BATCH_SIZE = 100;

export function useBatchPagination<T>(load: (cursor: string | null, signal: AbortSignal) => Promise<{
  items: T[]; nextCursor: string | null;
}>) {
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [localPage, setLocalPage] = useState(1);
  const [pageSize, setPageSize] = useState<PageSize>(PAGE_SIZES[0]);
  const cursor = cursors[cursors.length - 1];
  const pagesPerBatch = BATCH_SIZE / pageSize;
  const loadBatch = useCallback((signal: AbortSignal) => load(cursor, signal), [load, cursor]);
  const resource = useResource(loadBatch);
  const batch = resource.result.type === 'ready' ? resource.result.value : undefined;
  const localLastPage = Math.max(1, Math.ceil((batch?.items.length ?? 0) / pageSize));
  const pageInBatch = batch ? Math.min(localPage, localLastPage) : localPage;
  const offset = (pageInBatch - 1) * pageSize;
  const visible = batch?.items.slice(offset, offset + pageSize) ?? [];
  const page = (cursors.length - 1) * pagesPerBatch + pageInBatch;

  function previous() {
    if (pageInBatch > 1) {
      setLocalPage(pageInBatch - 1);
    } else if (cursors.length > 1) {
      setCursors((current) => current.slice(0, -1));
      setLocalPage(pagesPerBatch);
      resource.reload();
    }
  }
  function next() {
    if (pageInBatch < localLastPage) {
      setLocalPage(pageInBatch + 1);
    } else if (batch?.nextCursor) {
      const nextCursor = batch.nextCursor;
      setCursors((current) => [...current, nextCursor]);
      setLocalPage(1);
      resource.reload();
    }
  }
  function resize(size: PageSize) {
    setPageSize(size);
    setLocalPage(1);
    if (cursors.length > 1) {
      setCursors([null]);
      resource.reload();
    }
  }

  return {
    ...resource, items: visible,
    controls: {
      page, pageSize, count: batch ? visible.length : undefined,
      hasPrevious: page > 1, hasNext: pageInBatch < localLastPage || Boolean(batch?.nextCursor),
      previous, next, resize, pending: resource.result.type === 'loading',
    },
  };
}
