import type { IMilestoneTestEntry, IUser } from "../users/user.model.js";
import { computeExamDeadlineMeta } from "./student-tracking.util.js";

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

export function toSafeUser(user: IUser) {
  const withDerived = user as IUser & { avatarUrl?: string | null };
  const examMeta = computeExamDeadlineMeta(user.examDate);
  return {
    id: user._id.toString(),
    email: user.email,
    fullName: user.fullName,
    phone: user.phone ?? null,
    parentPhone: user.parentPhone ?? null,
    classLevelLabel: user.classLevelLabel ?? null,
    tuitionFee: user.tuitionFee ?? null,
    academicNotes: user.academicNotes ?? null,
    milestoneTests: serializeMilestoneTests(user.milestoneTests),
    daysToExam: examMeta.daysToExam,
    isExamWithinTwoMonths: examMeta.isExamWithinTwoMonths,
    role: user.role,
    targetBand: user.targetBand ?? null,
    examDate: user.examDate ?? null,
    status: user.status,
    accountTier: user.accountTier ?? "free",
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
