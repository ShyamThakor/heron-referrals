import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { AuditService } from '../audit/service.js';
import type { AuthenticatedUser } from '../auth/types.js';
import type {
  Database,
  ReferralPriority,
  TriageConditionLogic,
  TriageEligibleGroup,
  TriageOutcomeType,
} from '../db/types.js';
import {
  calculateAgeInYears,
  evaluateTriageRules,
  type TriageCondition,
  validRuleConditions,
  validRuleOutcome,
  type TriageRuleDefinition,
} from './rules-engine.js';

export class TriageRuleError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 404 | 409,
  ) {
    super(message);
    this.name = 'TriageRuleError';
  }
}

export interface UpsertTriageRuleInput {
  name: string;
  description?: string | null;
  isEnabled?: boolean;
  conditionLogic?: TriageConditionLogic;
  conditions: TriageCondition[];
  outcomeType: TriageOutcomeType;
  requiredAcceptances?: number | null;
  eligibleGroup?: TriageEligibleGroup | null;
  eligibleUserIds?: string[] | null;
  priority?: ReferralPriority | null;
  rejectionReason?: string | null;
}

function parseJsonField<T>(raw: unknown, fallback: T): T {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return (raw as T) ?? fallback;
}

function formatDateOnly(value: Date | string): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

export class TriageRuleService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly auditService: AuditService,
  ) {}

  private async validateRuleInput(
    organisationId: string,
    input: UpsertTriageRuleInput,
    executor: Kysely<Database>,
  ): Promise<void> {
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 255) {
      throw new TriageRuleError('Rule name must contain 1 to 255 characters', 400);
    }
    if ((input.description != null && (typeof input.description !== 'string' || input.description.trim().length > 1000))
      || (input.isEnabled !== undefined && typeof input.isEnabled !== 'boolean')) {
      throw new TriageRuleError('Invalid rule description or enabled flag', 400);
    }

    const autoReject = input.outcomeType === 'auto_reject';
    if (!validRuleConditions(input.conditionLogic === undefined ? 'and' : input.conditionLogic, input.conditions, input.outcomeType)) {
      throw new TriageRuleError('Invalid or contradictory triage rule conditions', 400);
    }

    const outcome = {
      outcomeType: input.outcomeType,
      requiredAcceptances: input.requiredAcceptances ?? (autoReject ? null : 1),
      eligibleGroup: input.eligibleGroup ?? (autoReject ? null : 'all_clinicians' as const),
      eligibleUserIds: input.eligibleUserIds ?? null,
      priority: input.priority ?? (autoReject ? null : 'normal' as const),
      rejectionReason: input.rejectionReason ?? null,
    };
    if (!validRuleOutcome(outcome)) {
      throw new TriageRuleError('Invalid or contradictory triage rule outcome', 400);
    }

    if (outcome.eligibleGroup === 'named_users' && outcome.eligibleUserIds) {
      const rows = await executor.selectFrom('users').select('id')
        .where('organisation_id', '=', organisationId)
        .where('is_active', '=', true)
        .where('role', 'in', ['clinician', 'admin'])
        .where('id', 'in', outcome.eligibleUserIds)
        .execute();
      if (rows.length !== outcome.eligibleUserIds.length) {
        throw new TriageRuleError('Named users must be active clinicians or admins in the organisation', 400);
      }
    } else if (input.isEnabled !== false && outcome.requiredAcceptances !== null) {
      const voters = await executor.selectFrom('users').select('id')
        .where('organisation_id', '=', organisationId).where('is_active', '=', true)
        .where('role', '=', outcome.eligibleGroup === 'all_admins' ? 'admin' : 'clinician')
        .limit(outcome.requiredAcceptances).execute();
      if (voters.length < outcome.requiredAcceptances) {
        throw new TriageRuleError('The rule has too few active eligible voters', 400);
      }
    }
  }

  private async lockRuleOrder(trx: Kysely<Database>, organisationId: string): Promise<void> {
    await trx.selectFrom('organisations').select('id').where('id', '=', organisationId)
      .forUpdate().executeTakeFirstOrThrow();
  }

  private mapRuleRow(row: {
    id: string;
    organisation_id: string;
    name: string;
    description: string | null;
    sort_order: number;
    is_enabled: boolean | number;
    condition_logic: 'and' | 'or';
    conditions_json: unknown;
    outcome_type: TriageOutcomeType;
    required_acceptances: number | null;
    eligible_group: TriageEligibleGroup | null;
    eligible_user_ids_json: unknown;
    priority: ReferralPriority | null;
    rejection_reason: string | null;
    deleted_at: Date | null;
    created_at: Date;
    updated_at: Date;
  }): TriageRuleDefinition & {
    organisationId: string;
    description: string | null;
    createdAt: Date;
    updatedAt: Date;
  } {
    return {
      id: row.id,
      organisationId: row.organisation_id,
      name: row.name,
      description: row.description,
      sortOrder: row.sort_order,
      isEnabled: Boolean(row.is_enabled),
      deletedAt: row.deleted_at,
      conditionLogic: row.condition_logic,
      conditions: parseJsonField<TriageCondition[] | null>(row.conditions_json, null),
      outcomeType: row.outcome_type,
      requiredAcceptances: row.required_acceptances,
      eligibleGroup: row.eligible_group,
      eligibleUserIds: row.eligible_user_ids_json == null ? null : parseJsonField<string[]>(
        row.eligible_user_ids_json,
        [],
      ),
      priority: row.priority,
      rejectionReason: row.rejection_reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async listRules(organisationId: string, executor: Kysely<Database> = this.db) {
    const rows = await executor
      .selectFrom('triage_rules')
      .selectAll()
      .where('organisation_id', '=', organisationId)
      .where('deleted_at', 'is', null)
      .orderBy('sort_order', 'asc')
      .orderBy('id', 'asc')
      .execute();

    return rows.map((row) => this.mapRuleRow(row));
  }

  async createRule(auth: AuthenticatedUser, input: UpsertTriageRuleInput) {
    const id = randomUUID();

    await this.db.transaction().execute(async (trx) => {
      await this.lockRuleOrder(trx, auth.organisationId);
      await this.validateRuleInput(auth.organisationId, input, trx);
      const maxOrderRow = await trx
        .selectFrom('triage_rules')
        .select((eb) => eb.fn.max<number>('sort_order').as('maxOrder'))
        .where('organisation_id', '=', auth.organisationId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();

      const nextOrder = Number(maxOrderRow?.maxOrder ?? 0) + 1;
      const isAutoReject = input.outcomeType === 'auto_reject';

      await trx
        .insertInto('triage_rules')
        .values({
          id,
          organisation_id: auth.organisationId,
          name: input.name.trim(),
          description: input.description?.trim() || null,
          sort_order: nextOrder,
          is_enabled: input.isEnabled ?? true,
          condition_logic: input.conditionLogic ?? 'and',
          conditions_json: JSON.stringify(input.conditions),
          outcome_type: input.outcomeType,
          required_acceptances: isAutoReject
            ? null
            : (input.requiredAcceptances ?? 1),
          eligible_group: isAutoReject
            ? null
            : (input.eligibleGroup ?? 'all_clinicians'),
          eligible_user_ids_json:
            !isAutoReject && input.eligibleGroup === 'named_users'
              ? JSON.stringify(input.eligibleUserIds ?? [])
              : null,
          priority: isAutoReject ? null : (input.priority ?? 'normal'),
          rejection_reason: isAutoReject
            ? input.rejectionReason!.trim()
            : null,
        })
        .execute();

      await this.auditService.recordForUser(
        auth,
        {
          action: 'triage_rule.created',
          entityType: 'triage_rule',
          entityId: id,
          details: { name: input.name.trim(), outcomeType: input.outcomeType },
        },
        trx,
      );
    });

    const rules = await this.listRules(auth.organisationId);
    return rules.find((r) => r.id === id)!;
  }

  async updateRule(
    auth: AuthenticatedUser,
    ruleId: string,
    input: UpsertTriageRuleInput,
  ) {

    await this.db.transaction().execute(async (trx) => {
      await this.lockRuleOrder(trx, auth.organisationId);
      await this.validateRuleInput(auth.organisationId, input, trx);
      const existing = await trx
        .selectFrom('triage_rules')
        .select('id')
        .where('id', '=', ruleId)
        .where('organisation_id', '=', auth.organisationId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();

      if (!existing) {
        throw new TriageRuleError('Triage rule not found', 404);
      }

      const isAutoReject = input.outcomeType === 'auto_reject';
      await trx
        .updateTable('triage_rules')
        .set({
          name: input.name.trim(),
          description: input.description?.trim() || null,
          is_enabled: input.isEnabled ?? true,
          condition_logic: input.conditionLogic ?? 'and',
          conditions_json: JSON.stringify(input.conditions),
          outcome_type: input.outcomeType,
          required_acceptances: isAutoReject
            ? null
            : (input.requiredAcceptances ?? 1),
          eligible_group: isAutoReject
            ? null
            : (input.eligibleGroup ?? 'all_clinicians'),
          eligible_user_ids_json:
            !isAutoReject && input.eligibleGroup === 'named_users'
              ? JSON.stringify(input.eligibleUserIds ?? [])
              : null,
          priority: isAutoReject ? null : (input.priority ?? 'normal'),
          rejection_reason: isAutoReject
            ? input.rejectionReason!.trim()
            : null,
        })
        .where('id', '=', ruleId)
        .where('organisation_id', '=', auth.organisationId)
        .execute();

      await this.auditService.recordForUser(
        auth,
        {
          action: 'triage_rule.updated',
          entityType: 'triage_rule',
          entityId: ruleId,
          details: { name: input.name.trim() },
        },
        trx,
      );
    });

    const rules = await this.listRules(auth.organisationId);
    return rules.find((r) => r.id === ruleId)!;
  }

  async reorderRules(auth: AuthenticatedUser, orderedIds: string[]) {
    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      throw new TriageRuleError('orderedIds must be a non-empty array', 400);
    }

    await this.db.transaction().execute(async (trx) => {
      await this.lockRuleOrder(trx, auth.organisationId);
      const existing = await trx
        .selectFrom('triage_rules')
        .select('id')
        .where('organisation_id', '=', auth.organisationId)
        .where('deleted_at', 'is', null)
        .execute();

      const existingIds = new Set(existing.map((r) => r.id));
      if (
        new Set(orderedIds).size !== existingIds.size ||
        orderedIds.length !== existingIds.size ||
        orderedIds.some((id) => !existingIds.has(id))
      ) {
        throw new TriageRuleError(
          'orderedIds must match all active triage rules in the organisation',
          400,
        );
      }

      for (let i = 0; i < orderedIds.length; i++) {
        await trx
          .updateTable('triage_rules')
          .set({ sort_order: i + 1 })
          .where('id', '=', orderedIds[i])
          .where('organisation_id', '=', auth.organisationId)
          .execute();
      }

      await this.auditService.recordForUser(
        auth,
        {
          action: 'triage_rules.reordered',
          entityType: 'triage_rule',
          entityId: auth.organisationId,
          details: { count: orderedIds.length },
        },
        trx,
      );
    });

    return this.listRules(auth.organisationId);
  }

  async setRuleEnabled(
    auth: AuthenticatedUser,
    ruleId: string,
    isEnabled: boolean,
  ) {
    await this.db.transaction().execute(async (trx) => {
      await this.lockRuleOrder(trx, auth.organisationId);
      if (isEnabled) {
        const row = await trx.selectFrom('triage_rules').selectAll().where('id', '=', ruleId)
          .where('organisation_id', '=', auth.organisationId).where('deleted_at', 'is', null).executeTakeFirst();
        if (!row) throw new TriageRuleError('Triage rule not found', 404);
        const rule = this.mapRuleRow(row);
        if (!rule.conditions) throw new TriageRuleError('Invalid rule conditions', 400);
        await this.validateRuleInput(auth.organisationId, { ...rule, conditions: rule.conditions, isEnabled: true }, trx);
      }

      const result = await trx
        .updateTable('triage_rules')
        .set({ is_enabled: isEnabled })
        .where('id', '=', ruleId)
        .where('organisation_id', '=', auth.organisationId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();

      if (Number(result.numUpdatedRows) === 0) {
        throw new TriageRuleError('Triage rule not found', 404);
      }

      await this.auditService.recordForUser(
        auth,
        {
          action: isEnabled ? 'triage_rule.enabled' : 'triage_rule.disabled',
          entityType: 'triage_rule',
          entityId: ruleId,
        },
        trx,
      );
    });

    const rules = await this.listRules(auth.organisationId);
    return rules.find((r) => r.id === ruleId)!;
  }

  async deleteRule(auth: AuthenticatedUser, ruleId: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await this.lockRuleOrder(trx, auth.organisationId);
      const result = await trx
        .updateTable('triage_rules')
        .set({ deleted_at: new Date(), is_enabled: false })
        .where('id', '=', ruleId)
        .where('organisation_id', '=', auth.organisationId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();

      if (Number(result.numUpdatedRows) === 0) {
        throw new TriageRuleError('Triage rule not found', 404);
      }

      await this.auditService.recordForUser(
        auth,
        {
          action: 'triage_rule.deleted',
          entityType: 'triage_rule',
          entityId: ruleId,
        },
        trx,
      );
    });
  }

  async previewForReferral(organisationId: string, referralId: string) {
    const referral = await this.db
      .selectFrom('referrals')
      .select([
        'id',
        'patient_id',
        'urgency',
        'specialty',
        'referring_practice',
        'referring_practice_confirmed',
        'urgency_confirmed',
        'specialty_confirmed',
        'status',
        'submitted_at',
      ])
      .where('id', '=', referralId)
      .where('organisation_id', '=', organisationId)
      .executeTakeFirst();

    if (!referral || !referral.patient_id) {
      throw new TriageRuleError(
        'Referral not found or patient not yet linked',
        404,
      );
    }

    if (!referral.urgency_confirmed || !referral.specialty_confirmed || !referral.urgency || !referral.specialty) {
      throw new TriageRuleError('Confirm urgency and specialty before previewing triage', 400);
    }

    const [patient, settings, rules] = await Promise.all([
      this.db
        .selectFrom('patients')
        .select('date_of_birth')
        .where('id', '=', referral.patient_id)
        .where('organisation_id', '=', organisationId)
        .executeTakeFirstOrThrow(),
      this.db
        .selectFrom('organisation_settings')
        .select('timezone')
        .where('organisation_id', '=', organisationId)
        .executeTakeFirst(),
      this.listRules(organisationId),
    ]);

    const timeZone = settings?.timezone ?? 'UTC';
    const age = calculateAgeInYears(
      formatDateOnly(patient.date_of_birth),
      referral.status === 'received' || referral.status === 'on_hold' ? new Date() : referral.submitted_at ?? new Date(),
      timeZone,
    );

    return evaluateTriageRules(
      {
        urgency: referral.urgency,
        specialty: referral.specialty,
        referringPractice: referral.referring_practice_confirmed ? referral.referring_practice : null,
        patientAgeYears: age,
      },
      rules,
    );
  }
}
