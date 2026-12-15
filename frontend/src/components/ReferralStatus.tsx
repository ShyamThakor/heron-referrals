import { label } from '../app/format';

const statusTone: Record<string, string> = {
  awaiting_triage: 'pending', on_hold: 'pending', rejected: 'rejected',
  triaged: 'positive', booked: 'positive', seen: 'positive',
};

export function ReferralStatus({ status }: { status: string }) {
  return <span className={`badge ${statusTone[status] ?? ''}`}>{label(status)}</span>;
}
