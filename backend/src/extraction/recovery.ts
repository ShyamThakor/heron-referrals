import type { ExpressionBuilder, Kysely } from 'kysely';
import type { Database } from '../db/types.js';
import type { ReferralExtractionQueue } from '../queue/referral-extraction.js';

export const RECOVERY_INTERVAL_MS = 30_000;
const REDISPATCH_DELAY_MS = 90_000;

export async function recoverStalePendingDocuments(
  db: Kysely<Database>,
  queue: ReferralExtractionQueue,
  reportError: (documentId: string, error: unknown) => void,
  now = new Date(),
): Promise<void> {
  const pendingCutoff = new Date(now.getTime() - RECOVERY_INTERVAL_MS);
  const recoverable = (eb: ExpressionBuilder<Database, 'referral_documents'>) => eb.and([
    eb.or([eb('recovery_after', 'is', null), eb('recovery_after', '<=', now)]),
    eb.or([
      eb.and([eb('processing_status', '=', 'pending'), eb('created_at', '<=', pendingCutoff)]),
      eb.and([
        eb('processing_status', '=', 'processing'),
        eb.or([eb('processing_expires_at', 'is', null), eb('processing_expires_at', '<=', now)]),
      ]),
    ]),
  ]);

  const documents = await db.selectFrom('referral_documents')
    .select(['id', 'organisation_id', 'referral_id', 'storage_key'])
    .where(recoverable)
    .orderBy('recovery_after').orderBy('created_at').orderBy('id')
    .limit(50).execute();

  for (const doc of documents) {
    try {
      const claimed = await db.updateTable('referral_documents')
        .set({ recovery_after: new Date(now.getTime() + REDISPATCH_DELAY_MS) })
        .where('id', '=', doc.id)
        .where('organisation_id', '=', doc.organisation_id)
        .where(recoverable)
        .executeTakeFirst();
      if (claimed.numUpdatedRows === 0n) continue;

      await queue.enqueue({
        organisationId: doc.organisation_id,
        referralId: doc.referral_id,
        documentId: doc.id,
        storageKey: doc.storage_key,
      });
    } catch (error) {
      // A failed dispatcher releases itself by expiration, including after a crash.
      reportError(doc.id, error);
    }
  }
}
