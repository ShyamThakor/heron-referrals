import type { ReferralListItem, ReferralListSort } from '../app/api';
import { label } from '../app/format';
import { Timestamp } from './Timestamp';
import { ReferralStatus } from './ReferralStatus';

export function ReferralTable({ referrals, sort, timezone, canBook }: {
  referrals: ReferralListItem[]; sort: ReferralListSort; timezone?: string; canBook: boolean;
}) {
  const ariaSort = sort.direction === 'asc' ? 'ascending' : 'descending';
  return (
    <div className="referral-table-scroll" role="region" tabIndex={0} aria-label="Scrollable referral results">
      <table className="referral-table referral-results-table">
        {timezone && <caption>Dates and times in {timezone}</caption>}
        <thead><tr>
          <th scope="col">Patient</th>
          <th scope="col">Status</th>
          <th scope="col">Specialty</th>
          <th scope="col">Urgency</th>
          <th scope="col" aria-sort={sort.sort === 'receivedAt' ? ariaSort : undefined}>Received</th>
          <th scope="col" aria-sort={sort.sort === 'updatedAt' ? ariaSort : undefined}>Last updated</th>
          <th scope="col">Urgent deadline</th>
          <th scope="col">Booking</th>
        </tr></thead>
        <tbody>{referrals.map((referral) => <tr key={referral.id}>
          <th scope="row">
            <a href={`#/${canBook ? 'booking' : 'referrals'}/${encodeURIComponent(referral.id)}`}>
              {referral.patient?.fullName ?? 'Unlinked patient'}
            </a>
            {canBook && ['received', 'on_hold'].includes(referral.status) &&
              <a className="referral-intake-link" href={`#/referrals/${encodeURIComponent(referral.id)}/review`}>
                {referral.status === 'on_hold' ? 'Review hold' : 'Continue intake'}
              </a>}
          </th>
          <td><ReferralStatus status={referral.status} /></td>
          <td>{label(referral.specialty)}</td>
          <td>
            {referral.urgency === 'urgent'
              ? <span className="badge urgent">{label(referral.urgency)}</span>
              : label(referral.urgency)}
            {referral.urgency && !referral.urgencyConfirmed && <span className="referral-cell-note">Unconfirmed</span>}
          </td>
          <td><Timestamp value={referral.receivedAt} timezone={timezone} /></td>
          <td><Timestamp value={referral.updatedAt} timezone={timezone} /></td>
          <td>
            <Timestamp value={referral.urgentDeadlineAt} timezone={timezone} />
            {referral.overdue && <span className="badge warning referral-overdue">Overdue</span>}
          </td>
          <td>{referral.appointmentAt || referral.bookedAt ? <div className="referral-booking-times">
            {referral.appointmentAt && <>
              <span>Appointment</span><Timestamp value={referral.appointmentAt} timezone={timezone} />
            </>}
            {referral.bookedAt && <>
              <span>Booked</span><Timestamp value={referral.bookedAt} timezone={timezone} />
            </>}
          </div> : '—'}</td>
        </tr>)}</tbody>
      </table>
    </div>
  );
}
