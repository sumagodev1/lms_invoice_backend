/* The vocabulary of milestones, shared by configuration, the engine and the Annexure services. */
export const ELIGIBILITY_TYPES = [
  'COMMENCEMENT',
  'MID_COURSE',
  'COMPLETION',
  'COMPLETION_CERTIFICATION',
  'ASSESSMENT',
  'PLACEMENT',
  'CUSTOM',
] as const;
export type EligibilityType = (typeof ELIGIBILITY_TYPES)[number];

export const DATE_METHODS = ['START_DATE', 'PERCENT_OF_DURATION', 'DAYS_FROM_START', 'END_DATE', 'DAYS_FROM_END', 'FIXED_DATE', 'DAYS_AFTER_PREVIOUS'] as const;
export type DateMethod = (typeof DATE_METHODS)[number];

export const VERIFICATION_KINDS = ['COMMENCEMENT', 'MID_COURSE', 'COMPLETION', 'CERTIFICATION', 'ASSESSMENT', 'PLACEMENT', 'ATTENDANCE'] as const;
export type VerificationKind = (typeof VERIFICATION_KINDS)[number];

export const MILESTONE_STATUSES = [
  'NOT_DUE',
  'UPCOMING',
  'DUE',
  'GENERATED',
  'PARTIALLY_PAID',
  'PAID',
  'OVERDUE',
  'NOT_ELIGIBLE',
  'CANCELLED',
] as const;
export type MilestoneStatus = (typeof MILESTONE_STATUSES)[number];

export interface RequiredDocument {
  code: string;
  label: string;
}

/* One milestone as configured (and as copied into a batch's snapshot). */
export interface MilestoneTerms {
  sequence: number;
  code: string;
  name: string;
  description: string | null;
  percentage: string;
  eligibility_type: EligibilityType;
  eligibility_condition: string;
  date_method: DateMethod;
  date_value: string | null;
  fixed_date: string | null;
  required_verifications: VerificationKind[];
  required_documents: RequiredDocument[];
  requires_approval: boolean;
  placement_threshold: string | null;
  not_payable_after_days: number | null;
  payment_terms_days: number | null;
}

/* A verification of a batch as the eligibility checks see it. */
export interface VerificationState {
  kind: VerificationKind;
  status: 'SUBMITTED' | 'APPROVED';
  event_date: string;
  documents: string[];
  placement_percentage: string | null;
}

export interface EligibilityContext {
  today: string;
  /* Whether invoices wait for their verifications (the setting invoice_needs_verification, OPEN_QUESTIONS Q-63). */
  verify: boolean;
  batch: { status: string; start_date: string | null; end_date: string | null };
  verifications: Map<VerificationKind, VerificationState>;
}

export const TYPE_LABEL: Record<EligibilityType, string> = {
  COMMENCEMENT: 'training commencement',
  MID_COURSE: 'mid-course',
  COMPLETION: 'course completion',
  COMPLETION_CERTIFICATION: 'completion and certification',
  ASSESSMENT: 'assessment',
  PLACEMENT: 'placement',
  CUSTOM: 'custom',
};

export const KIND_LABEL: Record<VerificationKind, string> = {
  COMMENCEMENT: 'Commencement',
  MID_COURSE: 'Mid-course',
  COMPLETION: 'Completion',
  CERTIFICATION: 'Certification',
  ASSESSMENT: 'Assessment',
  PLACEMENT: 'Placement',
  ATTENDANCE: 'Attendance',
};
