import type { ReactNode } from 'react';
import type { Api } from '../app/api';
import { useResource } from '../app/resource';
import { Loading, ReadError } from './ReadState';

export function OrganisationTime({ api, children }: {
  api: Api;
  children: (timezone: string | undefined) => ReactNode;
}) {
  const { result, reload } = useResource(api.getOrganisationTimezone);

  return <>
    {result.type === 'loading' && <Loading>Loading organisation timezone…</Loading>}
    {result.type === 'failed' && <ReadError message="Could not load the organisation timezone for timestamps." retry={reload} />}
    {children(result.type === 'ready' ? result.value : undefined)}
  </>;
}
