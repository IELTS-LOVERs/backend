import type { IMilestoneTestEntry, ITeacherProfile, IUser, TeacherMode } from "../users/user.model.js";
import { computeExamDeadlineMeta } from "./student-tracking.util.js";

export interface SafeTeacherProfile {
  mode: TeacherMode;
  assignedClassIds: string[];
  assignedStudentIds: string[];
  canGradeWriting: boolean;
  canGradeSpeaking: boolean;
  canGradePaidRequests: boolean;
  updatedAt: Date | null;
}

export function serializeTeacherProfile(profile?: ITeacherProfile | null): SafeTeacherProfile {
  return {
    mode: profile?.mode === "grader" ? "grader" : "full",
    assignedClassIds: (profile?.assignedClassIds ?? []).map((id) => id.toString()),
    assignedStudentIds: (profile?.assignedStudentIds ?? []).map((id) => id.toString()),
    canGradeWriting: profile?.canGradeWriting ?? true,
    canGradeSpeaking: profile?.canGradeSpeaking ?? true,
    canGradePaidRequests: profile?.canGradePaidRequests ?? false,
    updatedAt: profile?.updatedAt ?? null,
  };
}

export function serializeMilestoneTests(entries?: IMilestoneTestEntry[] | null) {
  return (entries ?? []).map((entry) => ({
    milestoneKey: entry.milestoneKey,
    label: entry.label ?? null,
    testDate: entry.testDate ?? null,
    listening: entry.listening ?? null,
    reading: entry.reading ?? null,
    writing: entry.writing ?? null,
    speaking: entry.speaking ?? null,
    notes: entry.notes ?? null,
  }));
}

export interface ToSafeUserOptions {
  hideEntranceMilestone?: boolean;
}

export function toSafeUser(user: IUser, options?: ToSafeUserOptions) {
  const withDerived = user as IUser & { avatarUrl?: string | null };
  const examMeta = computeExamDeadlineMeta(user.examDate);
  const milestoneEntries = options?.hideEntranceMilestone
    ? (user.milestoneTests ?? []).filter((entry) => entry.milestoneKey !== "entrance")
    : user.milestoneTests;
  return {
    id: user._id.toString(),
    email: user.email,
    fullName: user.fullName,
    phone: user.phone ?? null,
    parentPhone: user.parentPhone ?? null,
    classLevelLabel: user.classLevelLabel ?? null,
    tuitionFee: user.tuitionFee ?? null,
    academicNotes: user.academicNotes ?? null,
    milestoneTests: serializeMilestoneTests(milestoneEntries),
    daysToExam: examMeta.daysToExam,
    isExamWithinTwoMonths: examMeta.isExamWithinTwoMonths,
    role: user.role,
    ...(user.role === "teacher"
      ? { teacherProfile: serializeTeacherProfile(user.teacherProfile) }
      : {}),
    targetBand: user.targetBand ?? null,
    examDate: user.examDate ?? null,
    status: user.status,
    accountTier: user.accountTier ?? "free",
    proExpiresAt: user.proExpiresAt ?? null,
    proTrialEndsAt: user.proTrialEndsAt ?? null,
    gradingCredits: typeof user.gradingCredits === "number" ? user.gradingCredits : 0,
    hasGoogleLinked: Boolean(user.googleSub),
    approvedAt: user.approvedAt ?? null,
    rejectedReason: user.rejectedReason ?? null,
    pendingClassCode: user.pendingClassCode ?? null,
    avatarMediaId: user.avatarMediaId ? user.avatarMediaId.toString() : null,
    avatarUrl: withDerived.avatarUrl ?? null,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

export type SafeUser = ReturnType<typeof toSafeUser>;
