export type ReferralDocument = {
  id: string;
  originalFilename: string;
  processingStatus: 'pending' | 'processing' | 'completed' | 'failed';
};

export type ReferralExtraction = {
  patientName: string | null;
  patientNameConfidence: number | null;
  patientDob: string | null;
  patientDobConfidence: number | null;
  patientMrn: string | null;
  patientMrnConfidence: number | null;
  referringPractice: string | null;
  referringPracticeConfidence: number | null;
  referringDoctor: string | null;
  referringDoctorConfidence: number | null;
  letterDate: string | null;
  letterDateConfidence: number | null;
  urgency: string | null;
  urgencyConfidence: number | null;
  suggestedSpecialty: string | null;
  suggestedSpecialtyConfidence: number | null;
};

export type ReviewerGroup = 'named_users' | 'all_clinicians' | 'all_admins';

export type ReviewerAssignment = { group: ReviewerGroup | null; reviewerNames: string[] };

export type ReassignmentOptions = {
  candidates: { id: string; name: string; email: string; role: 'clinician' | 'admin' }[];
  remainingVotes: number;
  version: number;
  submissionRound: number;
};

export const reviewerGroupNames = { named_users: 'Named reviewers', all_clinicians: 'All clinicians', all_admins: 'All admins' };

export function assignmentLabel(assignment: ReviewerAssignment) {
  if (!assignment.group) return 'No assignment recorded';
  return assignment.reviewerNames.join(', ') || reviewerGroupNames[assignment.group];
}

export type ReferralWorkflowEvent = {
  id: string;
  action: string;
  at: string;
  actorName: string | null;
  assignmentChange?: { submissionRound: number; previous: ReviewerAssignment; next: ReviewerAssignment } | null;
};

export type SubmissionHistory = {
  rounds: {
    submissionRound: number;
    submittedAt: string | null;
    submittedByName: string | null;
    submissionAction: string | null;
    decidingRuleName: string | null;
    requiredAcceptances: number | null;
    outcome: 'require_acceptances' | 'auto_reject' | null;
    rejectionReason: string | null;
    onHoldComment: string | null;
    evaluation: { matchedRuleId: string | null; eligibleGroup: string | null; priority: string | null } | null;
    decisions: { id: string; decision: string; decidedAt: string; decidedByName: string | null; comment: string | null }[];
  }[];
};

export type TriageNote = { id: string; noteText: string; createdAt: string; authorName?: string | null; canEdit?: boolean; updatedAt: string; submissionRound?: number | null };
