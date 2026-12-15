import type { ReferralListItem } from '../app/api';
import { label } from '../app/format';
import { Timestamp } from './Timestamp';
import { ReferralStatus } from './ReferralStatus';

export function BookingTable({ referrals, timezone }: { referrals: ReferralListItem[]; timezone?: string }) {
  return (
    <>
      <p className="field-help booking-scroll-hint">Scroll to see appointments and actions.</p>
      <div className="referral-table-scroll" role="region" tabIndex={0} aria-label="Scrollable booking results">
        <table className="referral-table booking-table">
          {timezone && <caption>Dates and times in {timezone}</caption>}
          <thead><tr>
            <th scope="col">Referral</th>
            <th scope="col">Received date</th>
            <th scope="col">Urgency</th>
            <th scope="col">Booking status</th>
            <th scope="col">Appointment</th>
            <th scope="col">Action</th>
          </tr></thead>
          <tbody>{referrals.map((referral) => {
            const route = `#/booking/${encodeURIComponent(referral.id)}`;
            const ready = referral.status === 'triaged';
            return <tr key={referral.id}>
              <th scope="row">
                <a className="identifier" href={route}>{referral.id}</a>
                <span className="referral-cell-note">{label(referral.specialty)}</span>
              </th>
              <td><Timestamp value={referral.receivedAt} timezone={timezone} /></td>
              <td>
                {referral.urgency === 'urgent' ? <span className="badge urgent">Urgent</span> : label(referral.urgency)}
                {referral.urgency && !referral.urgencyConfirmed && <span className="referral-cell-note">Unconfirmed</span>}
              </td>
              <td>{ready ? <span className="badge positive">Ready to book</span> : <ReferralStatus status={referral.status} />}</td>
              <td><Timestamp value={referral.appointmentAt} timezone={timezone} /></td>
              <td><a className={ready ? 'button' : 'button secondary'} href={ready ? `${route}?appointment=open` : route}>
                {ready ? 'Book appointment' : referral.status === 'booked' ? 'View booking' : 'View referral'}
              </a></td>
            </tr>;
          })}</tbody>
        </table>
      </div>
    </>
  );
}
