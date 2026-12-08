import bcrypt from "bcrypt";
import mongoose from "mongoose";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { escapeRegExp } from "../../common/utils/escape-regexp.js";
import { logger } from "../../common/utils/logger.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import {
  invalidateGraderScopeCache,
  resolveGraderScope,
} from "../../common/utils/grader-scope.util.js";
import {
  assertTeacherCanManageStudent,
  getTeacherStudentScope,
} from "../../common/utils/student-access.js";
import { toVnDateKey, vnDayStartUtc } from "../practice/vn-date.util.js";
import { ClassModel } from "../classes/class.model.js";
import { SubscriptionModel } from "../billing/subscription.model.js";
import { MediaModel } from "../media/media.model.js";
import { resolveMediaUrlsByIds } from "../media/media.service.js";
import {
  deleteWarningsByStudent,
  getWarningCountsByStudent,
} from "../warnings/warning.service.js";
import { UPCOMING_EXAM_ALERT_DAYS } from "./student-tracking.util.js";
import {
  MILESTONE_KEYS,
  UserModel,
  type AccountTier,
  type IMilestoneTestEntry,
  type ITeacherProfile,
  type IUser,
  type TeacherMode,
  type UserStatus,
} from "./user.model.js";
import type {
  ApproveUserBody,
  CreateUserBody,
  ListStudentsQuery,
  ListUsersQuery,
  UpdateProfileBody,
  UpdateStudentTrackingBody,
  UpdateTeacherProfileBody,
} from "./user.validation.js";

export {
  acknowledgeWarning,
  deleteStudentWarning,
  getMyWarnings,
  issueStudentWarning,
  listStudentWarnings,
  type SerializedWarning,
} from "../warnings/warning.service.js";

const BCRYPT_SALT_ROUNDS = 12;
const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

export interface ActorContext {
  id: string;
  role: string;
  teacherMode?: TeacherMode;
}

export async function attachAvatarUrls(users: IUser[]): Promise<IUser[]> {
  const mediaIds = users
    .map((u) => (u.avatarMediaId ? String(u.avatarMediaId) : ""))
    .filter((id) => OBJECT_ID_REGEX.test(id));

  if (mediaIds.length === 0) return users;

  const urlMap = await resolveMediaUrlsByIds(mediaIds);
  for (const user of users) {
    const mediaId = user.avatarMediaId ? String(user.avatarMediaId) : "";
    (user as IUser & { avatarUrl?: string | null }).avatarUrl = mediaId
      ? urlMap.get(mediaId) ?? null
      : null;
  }
  return users;
}

export async function attachAvatarUrl(user: IUser): Promise<IUser> {
  await attachAvatarUrls([user]);
  return user;
}

function assertCanManageTargetUser(
  targetUser: IUser,
  actor?: ActorContext,
  options?: { forbidSelf?: boolean; selfMessage?: string }
): void {
  if (!actor) return;

  if (options?.forbidSelf && targetUser._id.toString() === actor.id) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      options.selfMessage ?? "Không thể thực hiện thao tác này lên chính tài khoản của bạn."
    );
  }

  if (actor.role === "teacher" && targetUser.role !== "student") {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Giáo viên chỉ có quyền quản lý tài khoản học viên."
    );
  }
}

export async function getProfile(userId: string): Promise<IUser> {
  const user = await UserModel.findById(userId).select(
    "-passwordHash -refreshSessions -activeSessionId"
  );

  if (!user) {
    throw new NotFoundError("Người dùng không tồn tại.");
  }

  return attachAvatarUrl(user);
}

export async function updateProfile(
  userId: string,
  data: UpdateProfileBody
): Promise<IUser> {
  const user = await UserModel.findById(userId);

  if (!user) {
    throw new NotFoundError("Người dùng không tồn tại.");
  }

  if (data.fullName !== undefined) user.fullName = data.fullName;
  if (data.phone !== undefined) {
    user.phone =
      data.phone && data.phone.trim().length > 0 ? data.phone.trim() : undefined;
  }
  if (data.targetBand !== undefined) {
    user.targetBand = data.targetBand === null ? undefined : data.targetBand;
  }
  if (data.examDate !== undefined) {
    user.examDate = data.examDate === null ? undefined : new Date(data.examDate);
  }
  if (data.avatarMediaId !== undefined) {
    if (!data.avatarMediaId) {
      user.avatarMediaId = undefined;
    } else {
      if (!OBJECT_ID_REGEX.test(data.avatarMediaId)) {
        throw new BadRequestError("VALIDATION_ERROR", "ID ảnh đại diện không hợp lệ.");
      }
      const media = await MediaModel.findById(data.avatarMediaId);
      if (!media) {
        throw new NotFoundError("Ảnh đại diện không tồn tại.");
      }
      if (media.type !== "image") {
        throw new BadRequestError("VALIDATION_ERROR", "Tệp được chọn không phải hình ảnh.");
      }
      if (media.uploadedBy.toString() !== userId) {
        throw new ForbiddenError(
          "FORBIDDEN",
          "Bạn không có quyền sử dụng tệp ảnh đại diện này."
        );
      }
      user.avatarMediaId = new mongoose.Types.ObjectId(data.avatarMediaId);
    }
  }

  await user.save();

  const updated = await UserModel.findById(userId).select(
    "-passwordHash -refreshSessions -activeSessionId"
  );
  return attachAvatarUrl(updated!);
}

export async function resetPassword(userId: string, newPassword: string): Promise<void> {
  const user = await UserModel.findById(userId);

  if (!user) {
    throw new NotFoundError("Người dùng không tồn tại.");
  }

  user.passwordHash = await bcrypt.hash(newPassword, BCRYPT_SALT_ROUNDS);
  user.tokenVersion = (user.tokenVersion ?? 0) + 1;
  // FIX-04: admin password reset invalidates every refresh session.
  user.refreshSessions = [];
  user.activeSessionId = undefined;
  await user.save();
  invalidateAuthUserCache(userId);

  logger.info("auth.admin_password_reset", { userId });
}

export interface UserSummary {
  total: number;
  byRole: {
    student: number;
    teacher: number;
    admin: number;
  };
  byStatus: {
    pending: number;
    active: number;
    inactive: number;
    suspended: number;
    rejected: number;
  };
}

export interface ListUsersResult {
  users: IUser[];
  warningCounts: Map<string, number>;
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  summary: UserSummary;
}

export async function listUsers(filters: ListUsersQuery): Promise<ListUsersResult> {
  const query: Record<string, unknown> = {};

  if (filters.role) query.role = filters.role;
  if (filters.status) query.status = filters.status;
  if (filters.accountTier) query.accountTier = filters.accountTier;

  if (filters.search && filters.search.trim().length > 0) {
    const searchRegex = new RegExp(escapeRegExp(filters.search.trim()), "i");
    query.$or = [{ email: searchRegex }, { fullName: searchRegex }];
  }

  const { page, limit } = filters;

  const [users, total, summaryRows] = await Promise.all([
    UserModel.find(query)
      .select("-passwordHash -refreshSessions -activeSessionId")
      .sort(filters.sort === "created_asc" ? { createdAt: 1, _id: 1 } : { createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    UserModel.countDocuments(query),
    UserModel.aggregate<{
      _id: { role?: string; status?: string };
      count: number;
    }>([
      {
        $group: {
          _id: { role: "$role", status: "$status" },
          count: { $sum: 1 },
        },
      },
    ]),
  ]);

  const summary: UserSummary = {
    total: 0,
    byRole: { student: 0, teacher: 0, admin: 0 },
    byStatus: { pending: 0, active: 0, inactive: 0, suspended: 0, rejected: 0 },
  };

  for (const row of summaryRows) {
    const count = row.count ?? 0;
    summary.total += count;
    const role = row._id?.role as keyof UserSummary["byRole"];
    if (role && role in summary.byRole) {
      summary.byRole[role] += count;
    }
    const status = row._id?.status as keyof UserSummary["byStatus"];
    if (status && status in summary.byStatus) {
      summary.byStatus[status] += count;
    }
  }

  const [, warningCounts] = await Promise.all([
    attachAvatarUrls(users),
    getWarningCountsByStudent(users.map((u) => String(u._id))),
  ]);

  return {
    users,
    warningCounts,
    page,
    limit,
    total,
    totalPages: Math.ceil(total / limit) || 1,
    summary,
  };
}

export interface StudentClassRef {
  id: string;
  name: string;
  code: string;
}

export interface RegisteredStudent {
  user: IUser;
  /** Các lớp học sinh đang thuộc về (rỗng = chưa vào lớp nào). */
  classes: StudentClassRef[];
  warningCount: number;
}

export interface ListStudentsResult {
  students: RegisteredStudent[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  upcomingExamCount: number;
}

function getUpcomingExamWindow(now = new Date()): { $gte: Date; $lte: Date } {
  const start = vnDayStartUtc(toVnDateKey(now));
  const end = new Date(
    start.getTime() + UPCOMING_EXAM_ALERT_DAYS * 86_400_000 + 86_399_999
  );
  return { $gte: start, $lte: end };
}

function parseOptionalTrackingDate(raw: string | null | undefined): Date | undefined {
  if (!raw) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return vnDayStartUtc(raw);
  }
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

/**
 * Danh sách tài khoản học sinh đã đăng ký, kèm lớp hiện tại và số cảnh cáo.
 */
export async function listRegisteredStudents(
  filters: ListStudentsQuery,
  actor?: ActorContext
): Promise<ListStudentsResult> {
  const query: Record<string, unknown> = { role: "student" };
  const andConditions: Record<string, unknown>[] = [];

  if (filters.status) query.status = filters.status;
  if (filters.accountTier) query.accountTier = filters.accountTier;

  if (filters.search && filters.search.trim().length > 0) {
    const searchRegex = new RegExp(escapeRegExp(filters.search.trim()), "i");
    const searchOr = [
      { email: searchRegex },
      { fullName: searchRegex },
      { phone: searchRegex },
      { parentPhone: searchRegex },
    ];
    if (!query.$or) {
      query.$or = searchOr;
    } else {
      andConditions.push({ $or: searchOr });
    }
  }

  let graderClassIds: mongoose.Types.ObjectId[] | undefined;

  if (actor?.role === "teacher" && actor.teacherMode === "grader") {
    if (filters.unassigned || filters.status === "pending" || filters.forClassPicker) {
      return {
        students: [],
        page: filters.page,
        limit: filters.limit,
        total: 0,
        totalPages: 1,
        upcomingExamCount: 0,
      };
    }

    const graderScope = await resolveGraderScope(actor.id);
    if (graderScope.studentIds.length === 0) {
      return {
        students: [],
        page: filters.page,
        limit: filters.limit,
        total: 0,
        totalPages: 1,
        upcomingExamCount: 0,
      };
    }

    graderClassIds = graderScope.classIds;
    andConditions.push({ _id: { $in: graderScope.studentIds } });
  } else if (actor?.role === "teacher" && !filters.forClassPicker) {
    const scope = await getTeacherStudentScope(actor.id, actor.teacherMode);
    const excludedIds = [
      ...scope.allEnrolledStudentIds,
      ...scope.foreignAssignedStudentIds,
    ];

    if (filters.unassigned) {
      if (excludedIds.length > 0) {
        andConditions.push({ _id: { $nin: excludedIds } });
      }
      if (scope.foreignClassCodes.length > 0) {
        andConditions.push({
          pendingClassCode: { $nin: scope.foreignClassCodes },
        });
      }
    } else {
      const unassignedCondition: Record<string, unknown> = {};
      if (excludedIds.length > 0) {
        unassignedCondition._id = { $nin: excludedIds };
      }
      if (scope.foreignClassCodes.length > 0) {
        unassignedCondition.pendingClassCode = { $nin: scope.foreignClassCodes };
      }

      andConditions.push({
        $or: [
          { _id: { $in: scope.myStudentIds } },
          unassignedCondition,
        ],
      });
    }
  } else if (filters.unassigned) {
    // Chỉ lấy học sinh chưa thuộc bất kỳ lớp nào.
    const enrolledStudentIds = await ClassModel.distinct("students");
    query._id = { $nin: enrolledStudentIds };
  }

  if (filters.excludeClassId && OBJECT_ID_REGEX.test(filters.excludeClassId)) {
    const cls = await ClassModel.findById(filters.excludeClassId)
      .select("students")
      .lean<{ students?: mongoose.Types.ObjectId[] }>();
    if (cls?.students?.length) {
      andConditions.push({ _id: { $nin: cls.students } });
    }
  }

  const examWindow = getUpcomingExamWindow();
  const baseQuery: Record<string, unknown> =
    andConditions.length > 0 ? { ...query, $and: andConditions } : query;
  const listQuery: Record<string, unknown> = filters.examSoon
    ? { ...query, $and: [...andConditions, { examDate: examWindow }] }
    : baseQuery;

  const { page, limit } = filters;

  const [users, total, upcomingExamCount] = await Promise.all([
    UserModel.find(listQuery)
      .select("-passwordHash -refreshSessions -activeSessionId")
      .sort(filters.examSoon ? { examDate: 1, createdAt: -1 } : { createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    UserModel.countDocuments(listQuery),
    filters.examSoon
      ? Promise.resolve<number | null>(null)
      : filters.includeUpcomingCount
        ? UserModel.countDocuments({
            ...query,
            $and: [...andConditions, { examDate: examWindow }],
          })
        : Promise.resolve<number>(0),
  ]);

  const userIds = users.map((user) => user._id.toString());
  const [classesByStudent, , warningCounts] = await Promise.all([
    getClassesByStudent(
      userIds,
      filters.forClassPicker ? undefined : actor,
      graderClassIds
    ),
    attachAvatarUrls(users),
    getWarningCountsByStudent(userIds),
  ]);

  return {
    students: users.map((user) => {
      const id = user._id.toString();
      return {
        user,
        classes: classesByStudent.get(id) ?? [],
        warningCount: warningCounts.get(id) ?? 0,
      };
    }),
    page,
    limit,
    total,
    totalPages: Math.ceil(total / limit) || 1,
    upcomingExamCount: upcomingExamCount ?? total,
  };
}

/** Gom lớp của từng học sinh trong một truy vấn (tránh N+1). */
async function getClassesByStudent(
  studentIds: string[],
  actor?: ActorContext,
  graderClassIds?: mongoose.Types.ObjectId[]
): Promise<Map<string, StudentClassRef[]>> {
  const result = new Map<string, StudentClassRef[]>();
  const validIds = studentIds.filter((id) => mongoose.isValidObjectId(id));
  if (validIds.length === 0) return result;

  const classFilter: Record<string, unknown> = {
    students: { $in: validIds.map((id) => new mongoose.Types.ObjectId(id)) },
  };
  if (actor?.role === "teacher" && actor.teacherMode === "grader") {
    if (!graderClassIds || graderClassIds.length === 0) {
      return result;
    }
    classFilter._id = { $in: graderClassIds };
  } else if (actor?.role === "teacher" && mongoose.isValidObjectId(actor.id)) {
    classFilter.teacherId = new mongoose.Types.ObjectId(actor.id);
  }

  const classes = await ClassModel.find(classFilter)
    .select("name code students")
    .sort({ name: 1 });

  const wanted = new Set(validIds);
  for (const cls of classes) {
    const ref: StudentClassRef = {
      id: cls._id.toString(),
      name: cls.name,
      code: cls.code,
    };

    for (const studentId of cls.students) {
      const key = studentId.toString();
      if (!wanted.has(key)) continue;
      const list = result.get(key);
      if (list) list.push(ref);
      else result.set(key, [ref]);
    }
  }

  return result;
}

export async function createUser(data: CreateUserBody): Promise<IUser> {
  const email = data.email.toLowerCase().trim();

  const existing = await UserModel.findOne({ email });
  if (existing) {
    throw new ConflictError("CONFLICT", "Email đã tồn tại.");
  }

  const passwordHash = await bcrypt.hash(data.password, BCRYPT_SALT_ROUNDS);

  const user = await UserModel.create({
    email,
    passwordHash,
    fullName: data.fullName,
    phone: data.phone,
    role: data.role,
    targetBand: data.targetBand,
    accountTier: data.accountTier ?? ((data.role as string) === "student" ? "free" : "premium"),
    status: "active",
  });

  logger.info("users.created", { userId: user._id.toString(), role: user.role });

  return user;
}

export async function approveUser(
  userId: string,
  data: ApproveUserBody,
  actor: ActorContext
): Promise<IUser> {
  const user = await UserModel.findById(userId);
  if (!user) {
    throw new NotFoundError("Người dùng không tồn tại.");
  }

  assertCanManageTargetUser(user, actor);

  const targetClass = user.pendingClassCode
    ? await ClassModel.findOne({ code: user.pendingClassCode })
    : null;

  await assertTeacherCanManageStudent(actor, user, {
    allowUnassigned: true,
    pendingClass: targetClass,
  });

  user.status = "active";
  user.accountTier = data.accountTier ?? "free";
  user.approvedBy = OBJECT_ID_REGEX.test(actor.id)
    ? new mongoose.Types.ObjectId(actor.id)
    : undefined;
  user.approvedAt = new Date();
  user.rejectedReason = undefined;

  if (targetClass) {
    await ClassModel.updateOne(
      { _id: targetClass._id },
      { $addToSet: { students: user._id } }
    );
    invalidateGraderScopeCache();
    user.pendingClassCode = undefined;
  }

  await user.save();
  invalidateAuthUserCache(userId);

  logger.info("users.approved", {
    userId,
    approvedBy: actor.id,
    accountTier: user.accountTier,
  });

  return attachAvatarUrl(user);
}

export async function rejectUser(
  userId: string,
  reason: string | undefined,
  actor: ActorContext
): Promise<IUser> {
  const user = await UserModel.findById(userId);
  if (!user) {
    throw new NotFoundError("Người dùng không tồn tại.");
  }

  assertCanManageTargetUser(user, actor, {
    forbidSelf: true,
    selfMessage: "Không thể tự từ chối tài khoản của chính mình.",
  });
  await assertTeacherCanManageStudent(actor, user, { allowUnassigned: true });

  user.status = "rejected";
  user.rejectedReason = reason && reason.trim().length > 0 ? reason.trim() : undefined;
  user.tokenVersion = (user.tokenVersion ?? 0) + 1;
  user.refreshSessions = [];
  user.activeSessionId = undefined;

  await user.save();
  invalidateAuthUserCache(userId);

  logger.info("users.rejected", { userId, rejectedBy: actor.id });

  return attachAvatarUrl(user);
}

export async function updateUserTier(
  userId: string,
  accountTier: AccountTier,
  actor: ActorContext
): Promise<IUser> {
  const user = await UserModel.findById(userId);
  if (!user) {
    throw new NotFoundError("Người dùng không tồn tại.");
  }

  assertCanManageTargetUser(user, actor);
  await assertTeacherCanManageStudent(actor, user, { allowUnassigned: false });

  const now = new Date();
  user.accountTier = accountTier;
  if (accountTier === "free") {
    user.proExpiresAt = null;
    user.proTrialEndsAt = null;
  } else {
    user.proExpiresAt = null;
  }
  await user.save();

  if (
    accountTier === "free" &&
    (Boolean((SubscriptionModel.updateMany as { mock?: unknown })?.mock) ||
      (mongoose.connection.readyState === 1 && Boolean(mongoose.connection.db)))
  ) {
    const actorObjId = OBJECT_ID_REGEX.test(actor.id)
      ? new mongoose.Types.ObjectId(actor.id)
      : undefined;
    await SubscriptionModel.updateMany(
      { userId: user._id, status: "active" },
      {
        $set: { status: "cancelled", endAt: now },
        $push: {
          history: {
            action: "cancelled",
            source: "admin_grant",
            ...(actorObjId ? { grantedBy: actorObjId } : {}),
            note: "Hạ bậc tài khoản về FREE",
            at: now,
          },
        },
      }
    );
  }
  invalidateAuthUserCache(userId);

  logger.info("users.tier_updated", {
    userId,
    accountTier,
    updatedBy: actor.id,
  });

  return attachAvatarUrl(user);
}

/**
 * Updates academic foundation / milestone tracking fields for a student.
 */
export async function updateStudentTracking(
  userId: string,
  data: UpdateStudentTrackingBody,
  actor: ActorContext
): Promise<IUser> {
  const user = await UserModel.findById(userId);
  if (!user) {
    throw new NotFoundError("Người dùng không tồn tại.");
  }

  if (user.role !== "student") {
    throw new BadRequestError("VALIDATION_ERROR", "Chỉ có thể cập nhật hồ sơ theo dõi cho tài khoản học viên.");
  }

  await assertTeacherCanManageStudent(actor, user, { allowUnassigned: true });

  if (data.phone !== undefined) {
    user.phone = data.phone?.trim() || undefined;
  }
  if (data.parentPhone !== undefined) {
    user.parentPhone = data.parentPhone?.trim() || undefined;
  }
  if (data.classLevelLabel !== undefined) {
    user.classLevelLabel = data.classLevelLabel?.trim() || undefined;
  }
  if (data.targetBand !== undefined) {
    user.targetBand = data.targetBand === null ? undefined : data.targetBand;
  }
  if (data.examDate !== undefined) {
    user.examDate = parseOptionalTrackingDate(data.examDate);
  }
  if (data.tuitionFee !== undefined) {
    user.tuitionFee = data.tuitionFee?.trim() || undefined;
  }
  if (data.academicNotes !== undefined) {
    user.academicNotes = data.academicNotes?.trim() || undefined;
  }
  if (data.milestoneTests !== undefined) {
    const byKey = new Map<string, IMilestoneTestEntry>();
    for (const entry of data.milestoneTests) {
      byKey.set(entry.milestoneKey, {
        milestoneKey: entry.milestoneKey,
        label: entry.label?.trim() || undefined,
        testDate: parseOptionalTrackingDate(entry.testDate) ?? null,
        listening: entry.listening ?? null,
        reading: entry.reading ?? null,
        writing: entry.writing ?? null,
        speaking: entry.speaking ?? null,
        notes: entry.notes?.trim() || undefined,
      });
    }
    user.milestoneTests = MILESTONE_KEYS
      .map((key) => byKey.get(key))
      .filter((item): item is IMilestoneTestEntry => Boolean(item));
  }

  await user.save();
  invalidateAuthUserCache(userId);

  logger.info("users.tracking_updated", { userId, updatedBy: actor.id });

  return attachAvatarUrl(user);
}

export async function updateUserStatus(
  userId: string,
  status: UserStatus,
  actor?: ActorContext
): Promise<IUser> {
  const user = await UserModel.findById(userId);

  if (!user) {
    throw new NotFoundError("Người dùng không tồn tại.");
  }

  assertCanManageTargetUser(user, actor, {
    forbidSelf: status !== "active",
    selfMessage: "Không thể tự khoá hoặc vô hiệu hoá chính tài khoản của bạn.",
  });

  if (actor && actor.role !== "admin" && user.role === "admin") {
    throw new ForbiddenError("FORBIDDEN", "Không được phép thay đổi trạng thái quản trị viên.");
  }

  if (actor) {
    await assertTeacherCanManageStudent(actor, user, { allowUnassigned: false });
  }

  user.status = status;

  if (status !== "active") {
    user.tokenVersion = (user.tokenVersion ?? 0) + 1;
    // FIX-04: non-active status revokes every refresh session for the account.
    user.refreshSessions = [];
    user.activeSessionId = undefined;
  }

  await user.save();
  invalidateAuthUserCache(userId);

  logger.info("users.status_updated", { userId, status, updatedBy: actor?.id });

  return attachAvatarUrl(user);
}

export async function deleteUser(
  userId: string,
  actor: ActorContext
): Promise<void> {
  const user = await UserModel.findById(userId);
  if (!user) {
    throw new NotFoundError("Người dùng không tồn tại.");
  }

  if (user._id.toString() === actor.id) {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Không thể tự xoá tài khoản của chính mình."
    );
  }

  if (user.role === "admin") {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Không được phép xoá tài khoản quản trị viên."
    );
  }

  assertCanManageTargetUser(user, actor);
  await assertTeacherCanManageStudent(actor, user, {
    allowUnassigned: false,
    forbidSharedClass: true,
  });

  // Keep Attempt records intact (UI handles null student safely) while cleaning up class memberships & warnings.
  await Promise.all([
    ClassModel.updateMany({ students: user._id }, { $pull: { students: user._id } }),
    deleteWarningsByStudent(user._id),
    UserModel.findByIdAndDelete(user._id),
  ]);

  invalidateAuthUserCache(userId);
  invalidateGraderScopeCache();
  logger.info("users.deleted", { userId, deletedBy: actor.id, role: user.role });
}

/**
 * Admin chủ động đăng xuất một người dùng khỏi mọi thiết bị.
 * Tăng tokenVersion để vô hiệu hoá luôn access token đang lưu hành.
 */
export async function revokeSessions(userId: string): Promise<void> {
  const user = await UserModel.findById(userId);

  if (!user) {
    throw new NotFoundError("Người dùng không tồn tại.");
  }

  user.refreshSessions = [];
  user.activeSessionId = undefined;
  user.tokenVersion = (user.tokenVersion ?? 0) + 1;
  await user.save();
  invalidateAuthUserCache(userId);

  logger.info("auth.admin_revoke_sessions", { userId });
}

export interface TeacherProfileDetail {
  mode: TeacherMode;
  assignedClassIds: string[];
  assignedStudentIds: string[];
  assignedClasses: Array<{
    id: string;
    name: string;
    code: string;
    teacherName: string | null;
  }>;
  assignedStudents: Array<{
    id: string;
    fullName: string;
    email: string;
  }>;
  canGradeWriting: boolean;
  canGradeSpeaking: boolean;
  canGradePaidRequests: boolean;
  updatedAt: Date | null;
}

export async function getTeacherProfile(targetUserId: string): Promise<TeacherProfileDetail> {
  if (!OBJECT_ID_REGEX.test(targetUserId)) {
    throw new BadRequestError("VALIDATION_ERROR", "ID người dùng không hợp lệ.");
  }

  const user = await UserModel.findById(targetUserId)
    .select("role fullName email teacherProfile")
    .lean<{
      _id: mongoose.Types.ObjectId;
      role: string;
      fullName: string;
      email: string;
      teacherProfile?: ITeacherProfile;
    } | null>();

  if (!user) {
    throw new NotFoundError("Người dùng không tồn tại.");
  }

  if (user.role !== "teacher") {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Chỉ tài khoản giáo viên mới có cấu hình phân quyền chấm bài."
    );
  }

  const profile = user.teacherProfile;
  const classIds = (profile?.assignedClassIds ?? []).map((id) => new mongoose.Types.ObjectId(id));
  const studentIds = (profile?.assignedStudentIds ?? []).map((id) => new mongoose.Types.ObjectId(id));

  const [classes, students] = await Promise.all([
    classIds.length > 0
      ? ClassModel.find({ _id: { $in: classIds } })
          .select("_id name code teacherId")
          .populate("teacherId", "fullName")
          .lean<
            Array<{
              _id: mongoose.Types.ObjectId;
              name: string;
              code: string;
              teacherId?: { fullName?: string } | mongoose.Types.ObjectId | null;
            }>
          >()
      : Promise.resolve([]),
    studentIds.length > 0
      ? UserModel.find({ _id: { $in: studentIds }, role: "student" })
          .select("_id fullName email")
          .lean<
            Array<{
              _id: mongoose.Types.ObjectId;
              fullName: string;
              email: string;
            }>
          >()
      : Promise.resolve([]),
  ]);

  return {
    mode: profile?.mode === "grader" ? "grader" : "full",
    assignedClassIds: classIds.map((id) => id.toString()),
    assignedStudentIds: studentIds.map((id) => id.toString()),
    assignedClasses: classes.map((cls) => {
      const teacherRef = cls.teacherId;
      const teacherName =
        teacherRef && typeof teacherRef === "object" && "fullName" in teacherRef
          ? (teacherRef.fullName ?? null)
          : null;
      return {
        id: cls._id.toString(),
        name: cls.name,
        code: cls.code,
        teacherName,
      };
    }),
    assignedStudents: students.map((stu) => ({
      id: stu._id.toString(),
      fullName: stu.fullName,
      email: stu.email,
    })),
    canGradeWriting: profile?.canGradeWriting ?? true,
    canGradeSpeaking: profile?.canGradeSpeaking ?? true,
    canGradePaidRequests: profile?.canGradePaidRequests ?? false,
    updatedAt: profile?.updatedAt ?? null,
  };
}

export async function updateTeacherProfile(
  targetUserId: string,
  body: UpdateTeacherProfileBody,
  adminId: string
): Promise<IUser> {
  if (!OBJECT_ID_REGEX.test(targetUserId)) {
    throw new BadRequestError("VALIDATION_ERROR", "ID người dùng không hợp lệ.");
  }

  const user = await UserModel.findById(targetUserId);
  if (!user) {
    throw new NotFoundError("Người dùng không tồn tại.");
  }

  if (user.role !== "teacher") {
    throw new BadRequestError(
      "VALIDATION_ERROR",
      "Chỉ tài khoản giáo viên mới có cấu hình phân quyền chấm bài."
    );
  }

  const uniqueClassIds = Array.from(
    new Set(
      body.assignedClassIds !== undefined
        ? body.assignedClassIds
        : (user.teacherProfile?.assignedClassIds ?? []).map((id) => id.toString())
    )
  );
  const uniqueStudentIds = Array.from(
    new Set(
      body.assignedStudentIds !== undefined
        ? body.assignedStudentIds
        : (user.teacherProfile?.assignedStudentIds ?? []).map((id) => id.toString())
    )
  );

  const classObjIds = uniqueClassIds.map((id) => new mongoose.Types.ObjectId(id));
  const studentObjIds = uniqueStudentIds.map((id) => new mongoose.Types.ObjectId(id));

  if (body.assignedClassIds !== undefined && classObjIds.length > 0) {
    const foundClasses = await ClassModel.countDocuments({ _id: { $in: classObjIds } });
    if (foundClasses !== classObjIds.length) {
      throw new BadRequestError("VALIDATION_ERROR", "Có lớp học được phân công không tồn tại.");
    }
  }

  if (body.assignedStudentIds !== undefined && studentObjIds.length > 0) {
    const foundStudents = await UserModel.countDocuments({
      _id: { $in: studentObjIds },
      role: "student",
    });
    if (foundStudents !== studentObjIds.length) {
      throw new BadRequestError(
        "VALIDATION_ERROR",
        "Có học viên được phân công không tồn tại hoặc không phải học viên."
      );
    }
  }

  user.teacherProfile = {
    mode: body.mode,
    assignedClassIds: classObjIds,
    assignedStudentIds: studentObjIds,
    canGradeWriting: body.canGradeWriting ?? user.teacherProfile?.canGradeWriting ?? true,
    canGradeSpeaking: body.canGradeSpeaking ?? user.teacherProfile?.canGradeSpeaking ?? true,
    canGradePaidRequests:
      body.canGradePaidRequests ?? user.teacherProfile?.canGradePaidRequests ?? false,
    updatedBy: OBJECT_ID_REGEX.test(adminId) ? new mongoose.Types.ObjectId(adminId) : undefined,
    updatedAt: new Date(),
  };

  await user.save();
  invalidateAuthUserCache(targetUserId);
  invalidateGraderScopeCache(targetUserId);

  logger.info("users.teacher_profile_updated", {
    targetUserId,
    mode: user.teacherProfile.mode,
    updatedBy: adminId,
  });

  return attachAvatarUrl(user);
}
