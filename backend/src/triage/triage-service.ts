import { referralReviewerIds, referralStaffNames } from '../referrals/detail-fields.js';
import { ReferralVersionConflict } from '../referrals/version-conflict.js';
import type { NotificationEvents } from '../notifications/events.js';
import { deadlineFromReceipt } from '../referrals/booking.js';
import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { AuditService } from '../audit/service.js';
import type { AuthenticatedUser } from '../auth/types.js';
import type {
  Database,
  ReferralStatus,
  SubmissionSnapshot,
  TriageDecisionType,
  TriageEligibleGroup,
} from '../db/types.js';
import { canReadReferral, isUserEligibleForTriage, isWaitingForUser } from '../referrals/access.js';
import { assertValidReferralTransition } from '../referrals/workflow.js';
import type { TriageRuleService } from './rule-service.js';
import { calculateAgeInYears, evaluateTriageRules } from './rules-engine.js';

export class TriageError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 403 | 404 | 409,
  ) {
    super(message);
    this.name = 'TriageError';
  }
}

function formatDateOnly(value: Date | string): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

interface ReferralPrecondition {
  expectedVersion: number;
  expectedSubmissionRound: number;
}

function checkReferralPrecondition(referral: { version: number; submission_round: number }, input: ReferralPrecondition): void {
  if (!Number.isSafeInteger(input?.expectedVersion) || input.expectedVersion < 1
    || !Number.isSafeInteger(input.expectedSubmissionRound) || input.expectedSubmissionRound < 0) {
    throw new TriageError('expectedVersion and expectedSubmissionRound must be valid integers', 400);
  }
  if (referral.version !== input.expectedVersion || referral.submission_round !== input.expectedSubmissionRound) {
    throw new ReferralVersionConflict(referral.version);
  }
}

export class TriageService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly ruleService: TriageRuleService,
    private readonly auditService: AuditService,
    private readonly notifications?: NotificationEvents,
  ) {}

  async submitForTriage(auth: AuthenticatedUser, referralId: string, input: ReferralPrecondition) {
    return this.db.transaction().execute(async (trx) => {
      const referral = await trx
        .selectFrom('referrals')
        .selectAll()
        .where('id', '=', referralId)
        .where('organisation_id', '=', auth.organisationId)
        .forUpdate()
        .executeTakeFirst();

      if (!referral) {
        throw new TriageError('Referral not found', 404);
      }

      checkReferralPrecondition(referral, input);
      if (referral.status !== 'received' && referral.status !== 'on_hold') {
        throw new TriageError(
          `Referral in "${referral.status}" state cannot be submitted for triage`,
          409,
        );
      }

      if (!referral.patient_id) {
        throw new TriageError(
          'A patient must be linked before submitting for triage',
          400,
        );
      }
      if (!referral.urgency || !referral.specialty || !referral.urgency_confirmed || !referral.specialty_confirmed) {
        throw new TriageError(
          'Confirm urgency and specialty before submitting for triage',
          400,
        );
      }

      // Rule changes take the exclusive version of this lock. Acquire it before
      // reading the rules or writing the foreign keys and submission audit.
      await trx.selectFrom('organisations').select('id')
        .where('id', '=', auth.organisationId).forShare().executeTakeFirstOrThrow();
      const now = new Date();
      const [patient, settings, rules] = await Promise.all([
        trx
          .selectFrom('patients')
          .select('date_of_birth')
          .where('id', '=', referral.patient_id)
          .where('organisation_id', '=', auth.organisationId)
          .executeTakeFirstOrThrow(),
        trx
          .selectFrom('organisation_settings')
          .select('timezone')
          .where('organisation_id', '=', auth.organisationId)
          .executeTakeFirst(),
        this.ruleService.listRules(auth.organisationId, trx),
      ]);

      const timeZone = settings?.timezone ?? 'UTC';
      const ageYears = calculateAgeInYears(
        formatDateOnly(patient.date_of_birth),
        now,
        timeZone,
      );

      const evaluation = evaluateTriageRules(
        {
          urgency: referral.urgency,
          specialty: referral.specialty,
          referringPractice: referral.referring_practice_confirmed ? referral.referring_practice : null,
          patientAgeYears: ageYears,
        },
        rules,
      );

      if (evaluation.outcomeType === 'require_acceptances') {
        const voters = await trx.selectFrom('users').select(['id', 'role'])
          .where('organisation_id', '=', auth.organisationId)
          .where('is_active', '=', true)
          .where('role', 'in', ['clinician', 'admin'])
          .execute();
        const eligibleCount = voters.filter((voter) => voter.id !== auth.userId
          && isUserEligibleForTriage(voter.id, voter.role, evaluation.eligibleGroup, evaluation.eligibleUserIds)).length;
        if (eligibleCount < (evaluation.requiredAcceptances ?? 1)) {
          throw new TriageError('The selected rule has too few eligible voters after excluding the submitter', 409);
        }
      }

      const nextRound = referral.submission_round + 1;
      const isAutoReject = evaluation.outcomeType === 'auto_reject';
      const nextStatus = isAutoReject ? 'rejected' : 'awaiting_triage';
      assertValidReferralTransition(referral.status, nextStatus);

      await trx
        .updateTable('referrals')
        .set({
          status: nextStatus,
          urgent_deadline_at: referral.urgency === 'urgent'
            ? referral.urgent_deadline_at ?? await deadlineFromReceipt(trx, auth.organisationId, referral.received_at)
            : null,
          submitted_by_user_id: auth.userId,
          submitted_at: now,
          submission_round: nextRound,
          deciding_rule_id: evaluation.matchedRuleId,
          deciding_rule_name: evaluation.matchedRuleName,
          required_acceptances: isAutoReject
            ? null
            : evaluation.requiredAcceptances,
          eligible_group: isAutoReject ? null : evaluation.eligibleGroup,
          eligible_user_ids_json:
            !isAutoReject && evaluation.eligibleUserIds
              ? JSON.stringify(evaluation.eligibleUserIds)
              : null,
          priority: isAutoReject ? referral.priority : evaluation.priority,
          on_hold_comment: null,
          rejection_reason: isAutoReject ? evaluation.rejectionReason : null,
          version: referral.version + 1,
        })
        .where('id', '=', referralId)
        .where('organisation_id', '=', auth.organisationId)
        .execute();

      const decidingRule = rules.find((rule) => rule.id === evaluation.matchedRuleId) ?? null;
      const snapshot: SubmissionSnapshot = { evaluation, rule: decidingRule };
      await trx.insertInto('referral_submission_rounds').values({
        organisation_id: auth.organisationId,
        referral_id: referralId,
        submission_round: nextRound,
        submitted_at: now,
        submitted_by_user_id: auth.userId,
        snapshot: JSON.stringify(snapshot),
      }).execute();

      await this.auditService.recordForUser(
        auth,
        {
          action: isAutoReject
            ? 'referral.auto_rejected'
            : referral.status === 'on_hold'
              ? 'referral.resubmitted'
              : 'referral.submitted',
          entityType: 'referral',
          entityId: referralId,
          details: {
            submissionRound: nextRound,
            decidingRuleId: evaluation.matchedRuleId,
            decidingRuleName: evaluation.matchedRuleName,
            status: nextStatus,
          },
          createdAt: now,
        },
        trx,
      );

      if (this.notifications) {
        const event = { organisationId: auth.organisationId, referralId, version: referral.version + 1, at: now };
        await this.notifications.stateChanged(trx, { ...event, previous: referral.status, status: nextStatus });
        if (isAutoReject) {
          await this.notifications.triageOutcome(trx, { ...event, round: nextRound, submitter: auth.userId, status: 'rejected' });
        } else {
          await this.notifications.triageRequested(trx, {
            ...event, round: nextRound, submitter: auth.userId,
            group: evaluation.eligibleGroup, eligibleIds: evaluation.eligibleUserIds,
          });
        }
      }

      return {
        referralId,
        status: nextStatus,
        submissionRound: nextRound,
        evaluation,
      };
    });
  }

  async getSubmissionHistory(auth: AuthenticatedUser, referralId: string) {
    return this.db.transaction().execute(async (trx) => {
      const referral = await trx.selectFrom('referrals').selectAll()
        .where('id', '=', referralId)
        .where('organisation_id', '=', auth.organisationId)
        .executeTakeFirst();
      if (!referral) throw new TriageError('Referral not found', 404);
      if (!(await canReadReferral(trx, auth, referral))) {
        throw new TriageError('You do not have access to this referral', 403);
      }

      const [submissions, decisions, submissionEvents] = await Promise.all([
        trx.selectFrom('referral_submission_rounds').selectAll()
          .where('organisation_id', '=', auth.organisationId)
          .where('referral_id', '=', referralId)
          .execute(),
        trx.selectFrom('triage_decisions').selectAll()
          .where('organisation_id', '=', auth.organisationId)
          .where('referral_id', '=', referralId)
          .orderBy('decided_at').orderBy('id').execute(),
        trx.selectFrom('audit_logs').select(['action', 'details', 'created_at', 'actor_user_id'])
          .where('organisation_id', '=', auth.organisationId)
          .where('entity_type', '=', 'referral')
          .where('entity_id', '=', referralId)
          .where('action', 'in', ['referral.submitted', 'referral.resubmitted', 'referral.auto_rejected'])
          .orderBy('created_at').orderBy('id').execute(),
      ]);

      const legacyEvents = new Map(submissionEvents.flatMap((event) => {
        const details = typeof event.details === 'string' ? JSON.parse(event.details) as Record<string, unknown> : event.details;
        return typeof details?.submissionRound === 'number'
          ? [[details.submissionRound, { ...event, details }] as const] : [];
      }));
      const submissionsByRound = new Map(submissions.map((submission) => [submission.submission_round, submission]));
      const decisionsByRound = new Map<number, typeof decisions>();
      for (const decision of decisions) {
        const existing = decisionsByRound.get(decision.submission_round);
        if (existing) existing.push(decision);
        else decisionsByRound.set(decision.submission_round, [decision]);
      }
      const numbers = new Set([...submissionsByRound.keys(), ...legacyEvents.keys(), ...decisionsByRound.keys()]);
      if (referral.submission_round > 0) numbers.add(referral.submission_round);

      const names = await referralStaffNames(trx, auth.organisationId, [
        referral.submitted_by_user_id,
        ...submissions.map((item) => item.submitted_by_user_id),
        ...submissionEvents.map((item) => item.actor_user_id),
        ...decisions.map((item) => item.decided_by_user_id),
      ]);

      return {
        referralId,
        currentSubmissionRound: referral.submission_round,
        rounds: [...numbers].sort((a, b) => a - b).map((round) => {
          const submission = submissionsByRound.get(round);
          const event = legacyEvents.get(round);
          const snapshot: SubmissionSnapshot | null = typeof submission?.snapshot === 'string'
            ? JSON.parse(submission.snapshot) as SubmissionSnapshot : submission?.snapshot ?? null;
          const isCurrent = round === referral.submission_round;
          const roundDecisions = decisionsByRound.get(round) ?? [];
          const legacyStatus = event?.details.status;
          const submitter = submission?.submitted_by_user_id ?? event?.actor_user_id ?? (isCurrent ? referral.submitted_by_user_id : null);
          return {
            submissionRound: round,
            submittedAt: submission?.submitted_at ?? event?.created_at ?? (isCurrent ? referral.submitted_at : null),
            submittedByUserId: submitter,
            submittedByName: submitter ? names.get(submitter) ?? null : null,
            submissionAction: event?.action ?? null,
            decidingRuleId: snapshot?.evaluation.matchedRuleId ?? (snapshot || !isCurrent ? null : referral.deciding_rule_id),
            decidingRuleName: snapshot?.evaluation.matchedRuleName
              ?? (typeof event?.details.decidingRuleName === 'string' ? event.details.decidingRuleName : null)
              ?? (isCurrent ? referral.deciding_rule_name : null),
            outcome: snapshot?.evaluation.outcomeType
              ?? (legacyStatus === 'rejected' ? 'auto_reject' : legacyStatus === 'awaiting_triage' ? 'require_acceptances' : null),
            requiredAcceptances: snapshot ? snapshot.evaluation.requiredAcceptances : isCurrent ? referral.required_acceptances : null,
            evaluation: snapshot?.evaluation ?? null,
            rule: snapshot?.rule ?? null,
            hasRuleSnapshot: snapshot !== null,
            rejectionReason: snapshot?.evaluation.rejectionReason
              ?? roundDecisions.find((decision) => decision.decision === 'reject')?.comment
              ?? (isCurrent ? referral.rejection_reason : null),
            onHoldComment: roundDecisions.find((decision) => decision.decision === 'on_hold')?.comment
              ?? (isCurrent ? referral.on_hold_comment : null),
            decisions: roundDecisions.map((decision) => ({
              id: decision.id,
              decision: decision.decision,
              decidedByUserId: decision.decided_by_user_id,
              decidedByName: names.get(decision.decided_by_user_id) ?? null,
              decidedAt: decision.decided_at,
              comment: auth.role === 'coordinator' && decision.decision === 'accept' ? null : decision.comment,
            })),
          };
        }),
      };
    });
  }

  async listWaitingForUser(auth: AuthenticatedUser) {
    const waiting = await this.db
      .selectFrom('referrals')
      .select([
        'id',
        'organisation_id',
        'patient_id',
        'status',
        'urgency',
        'specialty',
        'priority',
        'referring_practice',
        'referring_doctor',
        'submitted_by_user_id',
        'submitted_at',
        'submission_round',
        'required_acceptances',
        'eligible_group',
        'eligible_user_ids_json',
        'deciding_rule_name',
        'received_at',
      ])
      .where('organisation_id', '=', auth.organisationId)
      .where('status', '=', 'awaiting_triage')
      .orderBy('submitted_at', 'asc')
      .execute();

    const decisions = await this.db
      .selectFrom('triage_decisions')
      .select(['referral_id', 'submission_round'])
      .where('organisation_id', '=', auth.organisationId)
      .where('decided_by_user_id', '=', auth.userId)
      .execute();

    const decidedKeys = new Set(
      decisions.map((d) => `${d.referral_id}:${d.submission_round}`),
    );

    return waiting.filter((referral) =>
      isWaitingForUser(auth, referral) && !decidedKeys.has(`${referral.id}:${referral.submission_round}`),
    );
  }

  async recordDecision(
    auth: AuthenticatedUser,
    referralId: string,
    input: { decision: TriageDecisionType; submissionRound: number; expectedVersion?: number; comment?: string | null },
  ) {
    if (
      input.decision !== 'accept' &&
      input.decision !== 'reject' &&
      input.decision !== 'on_hold'
    ) {
      throw new TriageError('Invalid triage decision', 400);
    }

    if (!Number.isSafeInteger(input.submissionRound) || input.submissionRound < 1) {
      throw new TriageError('submissionRound must be a positive integer', 400);
    }
    if (input.comment != null && (typeof input.comment !== 'string' || input.comment.trim().length > 1000)) {
      throw new TriageError('comment must be a string of at most 1000 characters', 400);
    }
    const comment = input.comment?.trim() || null;
    if ((input.decision === 'reject' || input.decision === 'on_hold') && !comment) {
      throw new TriageError(
        `A comment/reason is required for "${input.decision}" decision`,
        400,
      );
    }

    return this.db.transaction().execute(async (trx) => {
      const referral = await trx
        .selectFrom('referrals')
        .selectAll()
        .where('id', '=', referralId)
        .where('organisation_id', '=', auth.organisationId)
        .forUpdate()
        .executeTakeFirst();

      if (!referral) {
        throw new TriageError('Referral not found', 404);
      }

      if (referral.status !== 'awaiting_triage') {
        throw new TriageError(
          `Cannot triage referral in "${referral.status}" state`,
          409,
        );
      }

      if (referral.submitted_by_user_id === auth.userId) {
        throw new TriageError(
          'You cannot triage a referral you submitted',
          403,
        );
      }

      if (!isWaitingForUser(auth, referral)) {
        throw new TriageError(
          'You are not eligible to triage this referral',
          403,
        );
      }

      if (referral.submission_round !== input.submissionRound ||
        (input.expectedVersion !== undefined && referral.version !== input.expectedVersion)) {
        throw new ReferralVersionConflict(referral.version);
      }

      const now = new Date();
      const decisionId = randomUUID();
      try {
        await trx
          .insertInto('triage_decisions')
          .values({
            id: decisionId,
            organisation_id: auth.organisationId,
            referral_id: referralId,
            submission_round: referral.submission_round,
            decided_by_user_id: auth.userId,
            decision: input.decision,
            comment,
            decided_at: now,
          })
          .execute();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/Duplicate entry/i.test(message)) {
          throw new TriageError(
            'You have already recorded a triage decision for this referral',
            409,
          );
        }
        throw error;
      }

      let nextStatus: ReferralStatus = referral.status;
      if (input.decision === 'reject') {
        assertValidReferralTransition(referral.status, 'rejected');
        nextStatus = 'rejected';
        await trx
          .updateTable('referrals')
          .set({
            status: 'rejected',
            rejection_reason: comment,
            version: referral.version + 1,
          })
          .where('id', '=', referralId)
          .where('organisation_id', '=', auth.organisationId)
          .execute();
      } else if (input.decision === 'on_hold') {
        assertValidReferralTransition(referral.status, 'on_hold');
        nextStatus = 'on_hold';
        await trx
          .updateTable('referrals')
          .set({
            status: 'on_hold',
            on_hold_comment: comment,
            version: referral.version + 1,
          })
          .where('id', '=', referralId)
          .where('organisation_id', '=', auth.organisationId)
          .execute();
      } else {
        const acceptCountRow = await trx
          .selectFrom('triage_decisions')
          .select((eb) => eb.fn.countAll<number>().as('count'))
          .where('organisation_id', '=', auth.organisationId)
          .where('referral_id', '=', referralId)
          .where('submission_round', '=', referral.submission_round)
          .where('decision', '=', 'accept')
          .executeTakeFirst();

        const acceptCount = Number(acceptCountRow?.count ?? 0);
        const required = referral.required_acceptances ?? 1;
        if (acceptCount >= required) {
          assertValidReferralTransition(referral.status, 'triaged');
          nextStatus = 'triaged';
        }
        await trx.updateTable('referrals')
          .set({ status: nextStatus, version: referral.version + 1,
            ...(nextStatus === 'triaged' ? { triaged_at: now } : {}) })
          .where('id', '=', referralId)
          .where('organisation_id', '=', auth.organisationId)
          .execute();
      }

      await this.auditService.recordForUser(
        auth,
        {
          action: `referral.triage_${input.decision}`,
          entityType: 'referral',
          entityId: referralId,
          details: {
            decisionId,
            decision: input.decision,
            submissionRound: referral.submission_round,
            resultingStatus: nextStatus,
          },
          createdAt: now,
        },
        trx,
      );

      if (nextStatus === referral.status) {
        await this.notifications?.referralChanged(trx, {
          organisationId: auth.organisationId, referralId, at: now, version: referral.version + 1,
        });
      }
      if (this.notifications && nextStatus !== referral.status) {
        const event = { organisationId: auth.organisationId, referralId, version: referral.version + 1, at: now };
        await this.notifications.stateChanged(trx, { ...event, previous: referral.status, status: nextStatus });
        if (nextStatus === 'rejected' || nextStatus === 'on_hold') {
          await this.notifications.triageOutcome(trx, {
            ...event, round: referral.submission_round, submitter: referral.submitted_by_user_id, status: nextStatus,
          });
        }
      }

      return {
        decisionId,
        decision: input.decision,
        status: nextStatus,
      };
    });
  }

  private async reassignmentReferral(trx: Kysely<Database>, auth: AuthenticatedUser, referralId: string, write: boolean) {
    if (auth.role !== 'admin') throw new TriageError('Insufficient permissions', 403);
    const query = trx.selectFrom('referrals')
      .select(['id', 'status', 'version', 'submitted_by_user_id', 'submission_round', 'required_acceptances',
        'eligible_group', 'eligible_user_ids_json'])
      .where('id', '=', referralId).where('organisation_id', '=', auth.organisationId);
    const referral = await (write ? query.forUpdate() : query.forShare()).executeTakeFirst();
    if (!referral) throw new TriageError('Referral not found', 404);
    return referral;
  }

  private async reassignmentContext(
    trx: Kysely<Database>, organisationId: string,
    referral: { id: string; submission_round: number; submitted_by_user_id: string | null; required_acceptances: number | null },
  ) {
    const decisions = await trx.selectFrom('triage_decisions').select(['decided_by_user_id', 'decision'])
      .where('organisation_id', '=', organisationId).where('referral_id', '=', referral.id)
      .where('submission_round', '=', referral.submission_round).execute();
    const alreadyDecided = new Set(decisions.map(({ decided_by_user_id }) => decided_by_user_id));
    const remainingVotes = Math.max(0, (referral.required_acceptances ?? 1) -
      decisions.filter(({ decision }) => decision === 'accept').length);
    const users = await trx.selectFrom('users').select(['id', 'name', 'email', 'role'])
      .where('organisation_id', '=', organisationId).where('is_active', '=', true)
      .where('role', 'in', ['clinician', 'admin']).orderBy('name').orderBy('id').forShare().execute();
    return {
      alreadyDecided, remainingVotes,
      candidates: users.filter(({ id }) => id !== referral.submitted_by_user_id && !alreadyDecided.has(id)),
    };
  }

  async getReassignmentOptions(auth: AuthenticatedUser, referralId: string) {
    return this.db.transaction().execute(async (trx) => {
      const referral = await this.reassignmentReferral(trx, auth, referralId, false);
      if (referral.status !== 'awaiting_triage') throw new TriageError('Only referrals awaiting triage can be reassigned', 409);
      const { candidates, remainingVotes } = await this.reassignmentContext(trx, auth.organisationId, referral);
      return { candidates, remainingVotes, version: referral.version, submissionRound: referral.submission_round };
    });
  }

  async reassignTriage(
    auth: AuthenticatedUser,
    referralId: string,
    eligibleUserIds: string[],
    input: ReferralPrecondition,
    eligibleGroup: TriageEligibleGroup = 'named_users',
  ) {
    if (!['named_users', 'all_clinicians', 'all_admins'].includes(eligibleGroup)) {
      throw new TriageError('Invalid reviewer group', 400);
    }
    if (!Array.isArray(eligibleUserIds) ||
        eligibleUserIds.some((id) => typeof id !== 'string' || !id.trim() || id.length > 36)) {
      throw new TriageError('eligibleUserIds must be an array of user IDs', 400);
    }
    const ids = [...new Set(eligibleUserIds.map((id) => id.trim()))];
    if ((eligibleGroup === 'named_users') !== (ids.length > 0)) {
      throw new TriageError('Select one or more named reviewers, or select a reviewer group without user IDs', 400);
    }

    return this.db.transaction().execute(async (trx) => {
      const referral = await this.reassignmentReferral(trx, auth, referralId, true);
      checkReferralPrecondition(referral, input);
      if (referral.status !== 'awaiting_triage') throw new TriageError('Only referrals awaiting triage can be reassigned', 409);

      const { candidates, remainingVotes, alreadyDecided } = await this.reassignmentContext(trx, auth.organisationId, referral);
      const selected = candidates.filter(({ id, role }) => isUserEligibleForTriage(id, role, eligibleGroup, ids));
      if (eligibleGroup === 'named_users' && selected.length !== ids.length) {
        throw new TriageError('Named reviewers must be active, eligible staff in the same organisation who have not voted', 400);
      }
      if (selected.length < remainingVotes) {
        throw new TriageError('Reassignment must provide enough eligible reviewers to complete triage', 400);
      }

      const beforeIds = referralReviewerIds(referral.eligible_user_ids_json);
      const beforeNames = await referralStaffNames(trx, auth.organisationId, beforeIds);
      const at = new Date();
      const version = referral.version + 1;
      await trx.updateTable('referrals').set({
        eligible_group: eligibleGroup,
        eligible_user_ids_json: eligibleGroup === 'named_users' ? JSON.stringify(ids) : null,
        version,
      }).where('id', '=', referralId).where('organisation_id', '=', auth.organisationId).execute();

      await this.auditService.recordForUser(auth, {
        action: 'referral.triage_reassigned', entityType: 'referral', entityId: referralId, createdAt: at,
        details: {
          submissionRound: referral.submission_round,
          previousAssignment: { group: referral.eligible_group, userIds: beforeIds,
            reviewerNames: beforeIds.flatMap((id) => beforeNames.get(id) ?? []) },
          newAssignment: { group: eligibleGroup, userIds: ids,
            reviewerNames: eligibleGroup === 'named_users' ? selected.map(({ name }) => name) : [] },
        },
      }, trx);

      const event = { organisationId: auth.organisationId, referralId, version, at };
      await this.notifications?.triageRequested(trx, {
        ...event, round: referral.submission_round, submitter: referral.submitted_by_user_id,
        group: eligibleGroup, eligibleIds: ids, alreadyDecided,
      });
      await this.notifications?.referralChanged(trx, event);
      return { referralId, eligibleGroup, eligibleUserIds: ids, version };
    });
  }

  async listTriageNotes(auth: AuthenticatedUser, referralId: string) {
    if (auth.role !== 'clinician' && auth.role !== 'admin') {
      throw new TriageError('Insufficient permissions', 403);
    }
    return this.db.transaction().execute(async (trx) => {
      const referral = await trx
        .selectFrom('referrals')
        .selectAll()
        .where('id', '=', referralId)
        .where('organisation_id', '=', auth.organisationId)
        .forShare()
        .executeTakeFirst();

      if (!referral) {
        throw new TriageError('Referral not found', 404);
      }

      if (!(await canReadReferral(trx, auth, referral))) {
        throw new TriageError('You do not have access to this referral', 403);
      }

      const notes = await trx
        .selectFrom('triage_notes')
        .select(['id', 'referral_id', 'author_user_id', 'note_text', 'created_at', 'updated_at', 'submission_round'])
        .where('organisation_id', '=', auth.organisationId)
        .where('referral_id', '=', referralId)
        .orderBy('created_at', 'asc')
        .execute();

      await this.auditService.recordForUser(auth, {
        action: 'triage_notes.viewed',
        entityType: 'referral',
        entityId: referralId,
        details: { noteCount: notes.length },
      }, trx);

      const names = await referralStaffNames(trx, auth.organisationId, notes.map((n) => n.author_user_id));
      return notes.map((n) => ({
        id: n.id,
        referralId: n.referral_id,
        authorUserId: n.author_user_id,
        canEdit: n.author_user_id === auth.userId,
        submissionRound: n.submission_round ?? null,
        authorName: names.get(n.author_user_id) ?? null,
        noteText: n.note_text,
        createdAt: n.created_at,
        updatedAt: n.updated_at,
      }));
    });
  }

  async createTriageNote(
    auth: AuthenticatedUser,
    referralId: string,
    noteText: string,
    edit?: { id: string; expectedUpdatedAt: string },
  ) {
    if (auth.role !== 'clinician' && auth.role !== 'admin') {
      throw new TriageError('Insufficient permissions', 403);
    }
    const trimmed = typeof noteText === 'string' ? noteText.trim() : '';
    if (!trimmed || Buffer.byteLength(trimmed) > 65_535) {
      throw new TriageError('noteText must contain 1 to 65535 bytes', 400);
    }

    const id = edit?.id ?? randomUUID();
    let now = new Date();

    await this.db.transaction().execute(async (trx) => {
      const referral = await trx
        .selectFrom('referrals')
        .selectAll()
        .where('id', '=', referralId)
        .where('organisation_id', '=', auth.organisationId)
        .forShare()
        .executeTakeFirst();

      if (!referral) {
        throw new TriageError('Referral not found', 404);
      }

      if (!(await canReadReferral(trx, auth, referral))) {
        throw new TriageError('You do not have access to this referral', 403);
      }

      if (edit) {
        const query = trx.selectFrom('triage_notes').select(['updated_at'])
          .where('organisation_id', '=', auth.organisationId).where('referral_id', '=', referralId)
          .where('id', '=', id).where('author_user_id', '=', auth.userId);
        const note = await query.forUpdate().executeTakeFirst();
        if (!note) throw new TriageError('Triage note not found', 404);
        if (note.updated_at.toISOString() !== edit.expectedUpdatedAt) {
          throw new TriageError('The note has changed. Reopen private notes and review the latest version.', 409);
        }
        now = new Date(Math.max(now.getTime(), note.updated_at.getTime() + 1));
        await trx.updateTable('triage_notes').set({ note_text: trimmed, updated_at: now })
          .where('organisation_id', '=', auth.organisationId).where('referral_id', '=', referralId)
          .where('id', '=', id).where('author_user_id', '=', auth.userId).execute();
      } else {
        await trx.insertInto('triage_notes').values({
          id, organisation_id: auth.organisationId, referral_id: referralId,
          author_user_id: auth.userId, note_text: trimmed, submission_round: referral.submission_round || null,
          created_at: now, updated_at: now,
        }).execute();
      }

      await this.auditService.recordForUser(
        auth,
        {
          action: edit ? 'triage_note.updated' : 'triage_note.created',
          entityType: 'referral',
          entityId: referralId,
          details: { noteId: id },
          createdAt: now,
        },
        trx,
      );
      await this.notifications?.referralChanged(trx, {
        organisationId: auth.organisationId, referralId, at: now, version: referral.version, clinicalOnly: true,
      });
    });

    return {
      id,
      referralId,
      authorUserId: auth.userId,
      noteText: trimmed,
      ...(edit ? {} : { createdAt: now }),
      updatedAt: now,
    };
  }
}
