import type { Kysely } from 'kysely';
import type { AuthenticatedUser } from '../auth/types.js';
import type { Database } from '../db/types.js';
import { hasOrganisationWideReferralAccess, referralDecisionQuery, waitingReferralPredicate } from './access.js';
import { bookingDetails } from './booking.js';
import { ReferralListCursor, type ReferralListQuery } from './list-query.js';

export function filteredReferrals(db: Kysely<Database>, auth: AuthenticatedUser, filters: ReferralListQuery['filters']) {
  let page = db.selectFrom('referrals')
    .where('referrals.organisation_id', '=', auth.organisationId);

  if (!hasOrganisationWideReferralAccess(auth.role)) {
    // Detail visibility includes both current eligibility and any historical decision.
    page = page.where((eb) => eb.or([
      waitingReferralPredicate(eb, auth.userId, 'clinician'),
      eb.exists(referralDecisionQuery(eb, auth.userId)),
    ]));
  }

  if (filters.status) page = page.where('referrals.status', '=', filters.status);
  if (filters.specialty) page = page.where('referrals.specialty', '=', filters.specialty);
  if (filters.urgency) page = page.where('referrals.urgency', '=', filters.urgency);
  if (filters.receivedFrom) page = page.where('referrals.received_at', '>=', filters.receivedFrom);
  if (filters.receivedTo) page = page.where('referrals.received_at', '<', filters.receivedTo);

  const clinicianId = filters.clinicianId;
  if (clinicianId) {
    page = page.where((eb) => {
      const target = eb.selectFrom('users').select('users.id')
        .whereRef('users.organisation_id', '=', 'referrals.organisation_id')
        .where('users.id', '=', clinicianId)
        .where('users.role', 'in', ['clinician', 'admin']);
      const decisions = referralDecisionQuery(eb, clinicianId);
      if (filters.clinicianScope === 'participated') {
        return eb.and([eb.exists(target), eb.exists(decisions)]);
      }
      return eb.and([
        eb.exists(target.where('users.is_active', '=', true).where((userEb) => userEb.or([
          userEb.and([userEb('users.role', '=', 'clinician'), waitingReferralPredicate(eb, clinicianId, 'clinician')]),
          userEb.and([userEb('users.role', '=', 'admin'), waitingReferralPredicate(eb, clinicianId, 'admin')]),
        ]))),
        eb.not(eb.exists(decisions.whereRef('triage_decisions.submission_round', '=', 'referrals.submission_round'))),
      ]);
    });
  }

  return page;
}

export class ReferralListService {
  private readonly cursors: ReferralListCursor;

  constructor(
    private readonly db: Kysely<Database>,
    cursorSecret: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.cursors = new ReferralListCursor(cursorSecret);
  }

  async list(auth: AuthenticatedUser, query: ReferralListQuery) {
    const now = this.now();
    const position = query.cursor === undefined ? undefined : this.cursors.decode(query.cursor, auth, query);
    const { filters, direction, limit } = query;
    const sort = query.sort === 'updatedAt' ? 'updated_at' : 'received_at';
    let page = filteredReferrals(this.db, auth, filters);

    if (position) {
      const comparison = direction === 'asc' ? '>' : '<';
      page = page.where((eb) => eb.or([
        eb(sort, comparison, position.timestamp),
        eb.and([eb(sort, '=', position.timestamp), eb('referrals.id', comparison, position.id)]),
      ]));
    }

    // Bound the referral set before joining patients. Repeat ordering in the outer query.
    const boundedPage = page.select([
      'referrals.id', 'referrals.organisation_id', 'referrals.patient_id', 'referrals.status',
      'referrals.specialty', 'referrals.urgency', 'referrals.urgency_confirmed', 'referrals.received_at',
      'referrals.updated_at', 'referrals.urgent_deadline_at', 'referrals.booked_at', 'referrals.appointment_at',
    ]).orderBy(sort, direction).orderBy('referrals.id', direction).limit(limit + 1).as('page');

    const rows = await this.db.selectFrom(boundedPage)
      .leftJoin('patients', (join) => join.onRef('patients.id', '=', 'page.patient_id')
        .onRef('patients.organisation_id', '=', 'page.organisation_id'))
      .select([
        'page.id', 'page.status', 'page.specialty', 'page.urgency', 'page.urgency_confirmed',
        'page.received_at', 'page.updated_at', 'page.urgent_deadline_at', 'page.booked_at', 'page.appointment_at',
        'patients.full_name as patient_name',
      ])
      .orderBy(`page.${sort}`, direction).orderBy('page.id', direction).execute();

    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      referrals: rows.slice(0, limit).map((referral) => ({
        id: referral.id,
        status: referral.status,
        patient: referral.patient_name === null ? null : { fullName: referral.patient_name },
        specialty: referral.specialty,
        urgency: referral.urgency,
        urgencyConfirmed: Boolean(referral.urgency_confirmed),
        receivedAt: referral.received_at,
        updatedAt: referral.updated_at,
        urgentDeadlineAt: referral.urgent_deadline_at,
        bookedAt: referral.booked_at,
        appointmentAt: referral.appointment_at,
        overdue: bookingDetails(referral, now).overdue,
      })),
      nextCursor: last ? this.cursors.encode({ id: last.id, timestamp: last[sort] }, auth, query) : null,
    };
  }
}
