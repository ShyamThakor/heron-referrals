import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { AuditService } from '../audit/service.js';
import type { AuthenticatedUser } from '../auth/types.js';
import type { Database } from '../db/types.js';
import {
  DEFAULT_DEADLINE_HOURS, DEFAULT_ORGANISATION_TIMEZONE, MAX_DEADLINE_HOURS, isDeadlineDuration, isOrganisationTimezone,
} from '../referrals/business-hours.js';

export class OrganisationSettingsError extends Error {
  readonly statusCode = 400;
}

export async function getOrganisationSettings(db: Kysely<Database>, organisationId: string) {
  const row = await db.selectFrom('organisation_settings').select(['timezone', 'urgent_deadline_business_hours'])
    .where('organisation_id', '=', organisationId).executeTakeFirst();
  return {
    timezone: row?.timezone ?? DEFAULT_ORGANISATION_TIMEZONE,
    urgentDeadlineBusinessHours: row?.urgent_deadline_business_hours ?? DEFAULT_DEADLINE_HOURS,
  };
}

export class OrganisationSettingsService {
  constructor(private readonly db: Kysely<Database>, private readonly audit: AuditService) {}

  get(organisationId: string) {
    return getOrganisationSettings(this.db, organisationId);
  }

  async getTimezone(organisationId: string) {
    const row = await this.db.selectFrom('organisation_settings').select('timezone')
      .where('organisation_id', '=', organisationId).executeTakeFirst();
    return isOrganisationTimezone(row?.timezone) ? row.timezone : null;
  }

  async update(auth: AuthenticatedUser, input: { timezone?: unknown; urgentDeadlineBusinessHours?: unknown }) {
    if (typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['timezone', 'urgentDeadlineBusinessHours'].includes(key))) {
      throw new OrganisationSettingsError('Unsupported organisation settings');
    }
    const { timezone, urgentDeadlineBusinessHours } = input;
    if (timezone === undefined && urgentDeadlineBusinessHours === undefined) {
      throw new OrganisationSettingsError('Supply timezone or urgentDeadlineBusinessHours');
    }
    if (timezone !== undefined && !isOrganisationTimezone(timezone)) {
      throw new OrganisationSettingsError('timezone must be an IANA timezone');
    }
    if (urgentDeadlineBusinessHours !== undefined && !isDeadlineDuration(urgentDeadlineBusinessHours)) {
      throw new OrganisationSettingsError(`urgentDeadlineBusinessHours must be an integer from 1 to ${MAX_DEADLINE_HOURS}`);
    }

    return this.db.transaction().execute(async (trx) => {
      await trx.selectFrom('organisations').select('id').where('id', '=', auth.organisationId)
        .forUpdate().executeTakeFirstOrThrow();
      const previous = await getOrganisationSettings(trx, auth.organisationId);
      const settings = {
        timezone: timezone ?? previous.timezone,
        urgentDeadlineBusinessHours: urgentDeadlineBusinessHours ?? previous.urgentDeadlineBusinessHours,
      };
      const values = { timezone: settings.timezone, urgent_deadline_business_hours: settings.urgentDeadlineBusinessHours };
      await trx.insertInto('organisation_settings').values({
        id: randomUUID(), organisation_id: auth.organisationId, ...values,
      }).onDuplicateKeyUpdate(values).execute();
      await this.audit.recordForUser(auth, {
        action: 'organisation.settings_updated', entityType: 'organisation', entityId: auth.organisationId,
        details: { previous, settings },
      }, trx);
      return settings;
    });
  }
}
