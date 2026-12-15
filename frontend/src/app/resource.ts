import { useEffect, useState } from 'react';
import { errorMessage } from './api';

type Result<T> = { type: 'loading' } | { type: 'failed'; message: string } | { type: 'ready'; value: T };

export function useResource<T>(load: (signal: AbortSignal) => Promise<T>) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<Result<T>>({ type: 'loading' });
  useEffect(() => {
    const abort = new AbortController();
    load(abort.signal).then(
      (value) => { if (!abort.signal.aborted) setResult({ type: 'ready', value }); },
      (error) => { if (!abort.signal.aborted) setResult({ type: 'failed', message: errorMessage(error) }); },
    );
    return () => abort.abort();
  }, [load, revision]);
  return {
    result,
    reload: () => {
      setResult({ type: 'loading' });
      setRevision((previous) => previous + 1);
    },
  };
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
