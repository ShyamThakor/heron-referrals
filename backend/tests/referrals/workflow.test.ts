import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertValidReferralTransition,
  canTransitionReferralStatus,
  InvalidWorkflowTransitionError,
} from '../../src/referrals/workflow.js';

describe('referral workflow transitions', () => {
  it('allows all specification-defined transitions', () => {
    assert.equal(canTransitionReferralStatus('received', 'awaiting_triage'), true);
    assert.equal(canTransitionReferralStatus('received', 'rejected'), true);
    assert.equal(canTransitionReferralStatus('awaiting_triage', 'on_hold'), true);
    assert.equal(canTransitionReferralStatus('awaiting_triage', 'rejected'), true);
    assert.equal(canTransitionReferralStatus('awaiting_triage', 'triaged'), true);
    assert.equal(canTransitionReferralStatus('on_hold', 'awaiting_triage'), true);
    assert.equal(canTransitionReferralStatus('on_hold', 'rejected'), true);
    assert.equal(canTransitionReferralStatus('triaged', 'booked'), true);
    assert.equal(canTransitionReferralStatus('booked', 'booked'), true);
    assert.equal(canTransitionReferralStatus('booked', 'seen'), true);
  });

  it('rejects invalid transitions and enforces finality of rejected and seen', () => {
    assert.throws(
      () => assertValidReferralTransition('received', 'triaged'),
      InvalidWorkflowTransitionError,
    );
    assert.throws(
      () => assertValidReferralTransition('received', 'booked'),
      InvalidWorkflowTransitionError,
    );
    assert.throws(
      () => assertValidReferralTransition('rejected', 'awaiting_triage'),
      InvalidWorkflowTransitionError,
    );
    assert.throws(
      () => assertValidReferralTransition('seen', 'booked'),
      InvalidWorkflowTransitionError,
    );
  });
});
