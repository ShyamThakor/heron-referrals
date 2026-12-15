import type { Kysely } from 'kysely';
import { hashPassword } from '../../auth/password.js';
import { parseReferralInstant } from '../../referrals/instant.js';
import type { Database } from '../types.js';
import { buildDemoDataset, DEMO_AS_OF, DEMO_NAMESPACE, DEMO_PASSWORD } from './demo-data.js';

const markerAction = 'seed.demo_completed';
const markerType = 'organisation';
const seedVersion = 1;

export class SeedArgumentError extends Error {}

export function parseDemoArguments(args: string[]): Date {
  if (!args.length) return new Date(DEMO_AS_OF);
  const date = args.length === 2 && args[0] === '--as-of' ? parseReferralInstant(args[1]) : undefined;
  if (!date || date.getUTCFullYear() < 1100 || date.getUTCFullYear() > 9998) {
    throw new SeedArgumentError('Usage: db:seed:demo [--as-of <ISO timestamp with an explicit UTC offset, year 1100–9998>]');
  }
  return date;
}

export class DemoSeedConflict extends Error {}

function requireIds(
  organisationId: string, table: string, expected: readonly { id: string }[], actual: readonly { id: string }[],
) {
  const found = new Set(actual.map(({ id }) => id));
  const missing = expected.find(({ id }) => !found.has(id));
  if (missing) {
    throw new DemoSeedConflict(`Demo organisation ${organisationId}: expected ${table} row ${missing.id} is missing or belongs to another organisation.`);
  }
}

async function validateTenant(trx: Kysely<Database>, tenant: ReturnType<typeof buildDemoDataset>[number]) {
  const { organisation, settings, users, patients, rules, referrals, rounds, decisions, note } = tenant;
  const id = organisation.id;
  requireIds(id, 'organisation_settings', [settings], await trx.selectFrom('organisation_settings')
    .select('id').where('organisation_id', '=', id).execute());
  requireIds(id, 'users', users, await trx.selectFrom('users').select('id')
    .where('organisation_id', '=', id).where('id', 'in', users.map((user) => user.id)).execute());

  const referralIds = referrals.map((referral) => referral.id);
  const actualReferrals = await trx.selectFrom('referrals')
    .select(['id', 'patient_id', 'deciding_rule_id', 'submitted_by_user_id', 'submission_round'])
    .where('organisation_id', '=', id).where('id', 'in', referralIds).execute();
  requireIds(id, 'referrals', referrals, actualReferrals);

  // A referral can be relinked or resubmitted using a new rule. Check its current
  // references for tenant ownership without comparing mutable workflow fields.
  const patientIds = [...new Set([...patients.map((patient) => patient.id),
    ...actualReferrals.flatMap(({ patient_id }) => patient_id === null ? [] : [patient_id])])];
  const ruleIds = [...new Set([...rules.map((rule) => rule.id),
    ...actualReferrals.flatMap(({ deciding_rule_id }) => deciding_rule_id === null ? [] : [deciding_rule_id])])];
  requireIds(id, 'patients', patientIds.map((id) => ({ id })), await trx.selectFrom('patients')
    .select('id').where('organisation_id', '=', id).where('id', 'in', patientIds).execute());
  requireIds(id, 'triage_rules', ruleIds.map((id) => ({ id })), await trx.selectFrom('triage_rules')
    .select('id').where('organisation_id', '=', id).where('id', 'in', ruleIds).execute());

  const actualRounds = await trx.selectFrom('referral_submission_rounds')
    .select(['referral_id', 'submission_round', 'submitted_by_user_id'])
    .where('organisation_id', '=', id).where('referral_id', 'in', referralIds).execute();
  const roundKey = (row: { referral_id: string; submission_round: number }) => `${row.referral_id}/${row.submission_round}`;
  const roundOwners = new Map(actualRounds.map((row) => [roundKey(row), row.submitted_by_user_id]));
  for (const round of rounds) {
    const key = roundKey(round);
    if (roundOwners.get(key) !== round.submitted_by_user_id) {
      throw new DemoSeedConflict(`Demo organisation ${id}: expected submission round ${key} is missing or has a different submitter.`);
    }
  }
  for (const referral of actualReferrals) {
    const key = roundKey({ referral_id: referral.id, submission_round: referral.submission_round });
    if (referral.submission_round > 0 && roundOwners.get(key) !== referral.submitted_by_user_id) {
      throw new DemoSeedConflict(`Demo organisation ${id}: current submission round ${key} is missing or has a different submitter.`);
    }
  }

  const actualDecisions = await trx.selectFrom('triage_decisions')
    .select(['id', 'referral_id', 'submission_round', 'decided_by_user_id'])
    .where('organisation_id', '=', id).where('id', 'in', decisions.map((decision) => decision.id)).execute();
  requireIds(id, 'triage_decisions', decisions, actualDecisions);
  const decisionById = new Map(actualDecisions.map((decision) => [decision.id, decision]));
  for (const decision of decisions) {
    const actual = decisionById.get(decision.id);
    if (actual?.referral_id !== decision.referral_id || actual.submission_round !== decision.submission_round
      || actual.decided_by_user_id !== decision.decided_by_user_id) {
      throw new DemoSeedConflict(`Demo organisation ${id}: decision ${decision.id} has a different referral, round or voter.`);
    }
  }

  const actualNote = await trx.selectFrom('triage_notes').select(['referral_id', 'author_user_id'])
    .where('organisation_id', '=', id).where('id', '=', note.id).executeTakeFirst();
  if (actualNote?.referral_id !== note.referral_id || actualNote.author_user_id !== note.author_user_id) {
    throw new DemoSeedConflict(`Demo organisation ${id}: private note ${note.id} is missing or has a different referral or author.`);
  }
}

export async function seedDemo(db: Kysely<Database>, asOf: Date) {
  const tenants = buildDemoDataset(asOf);
  const reference = asOf.toISOString();

  return db.transaction().execute(async (trx) => {
    const organisationIds = tenants.map(({ organisation }) => organisation.id);
    const existing = await trx.selectFrom('organisations').select('id').where('id', 'in', organisationIds)
      .execute();
    if (existing.length) {
      if (existing.length !== tenants.length) throw new DemoSeedConflict('Only one demo organisation ID is occupied.');
      for (const { organisation, markerId } of tenants) {
        const marker = await trx.selectFrom('audit_logs').selectAll().where('organisation_id', '=', organisation.id)
          .where('id', '=', markerId).executeTakeFirst();
        if (!marker || marker.action !== markerAction || marker.entity_type !== markerType || marker.entity_id !== organisation.id) {
          throw new DemoSeedConflict('A reserved demo organisation exists without its completion record.');
        }
        const details = typeof marker.details === 'string' ? JSON.parse(marker.details) : marker.details;
        if (details?.namespace !== DEMO_NAMESPACE || details?.version !== seedVersion || details?.asOf !== reference) {
          throw new DemoSeedConflict('The demo dataset already exists with different seed options or version.');
        }
      }
      for (const tenant of tenants) await validateTenant(trx, tenant);
      return { created: false, tenants };
    }

    for (const tenant of tenants) {
      const { organisation, settings, users, patients, rules, referrals, rounds, decisions, note, markerId } = tenant;
      await trx.insertInto('organisations').values(organisation).execute();
      await trx.insertInto('organisation_settings').values(settings).execute();
      for (const user of users) {
        await trx.insertInto('users').values({ ...user, password_hash: await hashPassword(DEMO_PASSWORD) }).execute();
      }
      for (const patient of patients) await trx.insertInto('patients').values(patient).execute();
      for (const rule of rules) await trx.insertInto('triage_rules').values(rule).execute();
      for (const referral of referrals) await trx.insertInto('referrals').values(referral).execute();
      for (const round of rounds) await trx.insertInto('referral_submission_rounds').values(round).execute();
      for (const decision of decisions) await trx.insertInto('triage_decisions').values(decision).execute();
      await trx.insertInto('triage_notes').values(note).execute();
      await trx.insertInto('audit_logs').values({
        id: markerId, organisation_id: organisation.id, actor_user_id: null,
        action: markerAction, entity_type: markerType, entity_id: organisation.id,
        details: JSON.stringify({ namespace: DEMO_NAMESPACE, version: seedVersion, asOf: reference }),
      }).execute();
    }
    return { created: true, tenants };
  });
}
