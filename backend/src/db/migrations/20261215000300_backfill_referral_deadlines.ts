import type { Kysely } from 'kysely';
import { getOrganisationSettings } from '../../organisations/settings.js';
import { calculateBusinessDeadline } from '../../referrals/business-hours.js';
import type { Database } from '../types.js';

export async function up(db: Kysely<Database>): Promise<void> {
  // A retry selects only rows whose deadlines have not been written.
  let afterId = '';
  while (true) {
    const batch = await db.selectFrom('referrals').select(['id', 'organisation_id', 'received_at'])
      .where('urgency', '=', 'urgent').where('urgent_deadline_at', 'is', null)
      .where((eb) => eb.or([eb('urgency_confirmed', '=', true), eb('submitted_at', 'is not', null)]))
      .where('id', '>', afterId).orderBy('id').limit(250).execute();
    if (!batch.length) return;

    await db.transaction().execute(async (trx) => {
      const settings = new Map<string, Awaited<ReturnType<typeof getOrganisationSettings>>>();
      for (const referral of batch) {
        const config = settings.get(referral.organisation_id) ?? await getOrganisationSettings(trx, referral.organisation_id);
        settings.set(referral.organisation_id, config);
        const deadline = calculateBusinessDeadline(referral.received_at, config.timezone, config.urgentDeadlineBusinessHours);
        await trx.updateTable('referrals').set({ urgent_deadline_at: deadline })
          .where('organisation_id', '=', referral.organisation_id).where('id', '=', referral.id)
          .where('urgent_deadline_at', 'is', null).execute();
      }
    });
    afterId = batch[batch.length - 1].id;
  }
}

// Leave stored deadlines intact; the schema migration owns removal of these columns.
export async function down(): Promise<void> {}
