export type PatientIdentity = { fullName: string | null; dateOfBirth: string | null; clinicMrn: string | null };
export type PatientMatch = PatientIdentity & { id: string; fullName: string; dateOfBirth: string };
export type PatientMatching = { outcome: string; matches: PatientMatch[] };

export type ReferralReview = {
  expectedVersion: number;
  urgency: string;
  specialty: string;
  referringPractice: string | null;
  referringDoctor: string | null;
  letterDate: string | null;
  reviewedPatient?: PatientIdentity;
};

export type SubmissionResult = {
  status: string;
  submissionRound: number;
  evaluation: {
    matchedRuleName: string;
    eligibleGroup: string | null;
    requiredAcceptances: number | null;
    rejectionReason: string | null;
  };
};
