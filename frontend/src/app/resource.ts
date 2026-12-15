import { useCallback, useEffect, useState } from 'react';
import { ApiError, errorMessage } from './api';

type Result<T> = { type: 'loading' } | { type: 'failed'; message: string } | { type: 'ready'; value: T };

export function useResource<T>(load: (signal: AbortSignal) => Promise<T>, retainOnNetworkFailure = false) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<Result<T>>({ type: 'loading' });
  const [refreshError, setRefreshError] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    load(abort.signal).then(
      (value) => {
        if (!abort.signal.aborted) {
          setRefreshError('');
          setResult({ type: 'ready', value });
        }
      },
      (error: unknown) => {
        if (abort.signal.aborted) return;
        const message = errorMessage(error);
        if (retainOnNetworkFailure && (!(error instanceof ApiError) || error.status >= 500)) {
          setRefreshError(message);
          setResult((previous) => previous.type === 'ready' ? previous : { type: 'failed', message });
        } else {
          setResult({ type: 'failed', message });
        }
      },
    );
    return () => abort.abort();
  }, [load, revision, retainOnNetworkFailure]);
  const refresh = useCallback(() => setRevision((previous) => previous + 1), []);
  const reload = useCallback(() => {
    setResult({ type: 'loading' });
    refresh();
  }, [refresh]);
  return { result, refreshError, refresh, reload };
}

// Cancel a pending request when its form is left. The server may already have committed it.
export function useFormRequest() {
  const [controller] = useState(() => ({ current: null as AbortController | null }));
  useEffect(() => () => controller.current?.abort(), [controller]);
  return () => {
    controller.current?.abort();
    controller.current = new AbortController();
    return controller.current.signal;
  };
}
