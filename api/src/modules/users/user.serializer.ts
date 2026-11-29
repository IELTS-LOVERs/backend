import type { IUser } from "../users/user.model.js";

export function toSafeUser(user: IUser) {
  const withDerived = user as IUser & { avatarUrl?: string | null };
  return {
    id: user._id.toString(),
    email: user.email,
    fullName: user.fullName,
    phone: user.phone ?? null,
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
