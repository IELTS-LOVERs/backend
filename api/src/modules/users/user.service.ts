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
  assertTeacherCanManageStudent,
  canStaffViewStudent,
  getTeacherStudentScope,
} from "../../common/utils/student-access.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { ClassModel } from "../classes/class.model.js";
import { MediaModel } from "../media/media.model.js";
import { resolveMediaUrlsByIds } from "../media/media.service.js";
import { StudentWarningModel, type IStudentWarning } from "../warnings/warning.model.js";
import {
  UserModel,
  type AccountTier,
  type IUser,
  type UserStatus,
} from "./user.model.js";
import type {
  ApproveUserBody,
  CreateUserBody,
  IssueWarningBody,
  ListStudentsQuery,
  ListUsersQuery,
  UpdateProfileBody,
} from "./user.validation.js";

const BCRYPT_SALT_ROUNDS = 12;
const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

export interface ActorContext {
  id: string;
  role: string;
}

export interface SerializedWarning {
  id: string;
  studentId: string;
  issuedBy: string;
  issuedByName?: string | null;
  issuedByRole?: string | null;
  classId: string | null;
  assignmentId: string | null;
  reason: string;
  acknowledgedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

function serializeWarning(doc: IStudentWarning): SerializedWarning {
  const issuer = doc.issuedBy as unknown as
    | mongoose.Types.ObjectId
    | { _id: mongoose.Types.ObjectId; fullName?: string; role?: string };
  const issuerId =
    issuer && typeof issuer === "object" && "_id" in issuer
      ? issuer._id.toString()
      : String(doc.issuedBy);
  const issuedByName =
    issuer && typeof issuer === "object" && "fullName" in issuer
      ? issuer.fullName ?? null
      : null;
  const issuedByRole =
    issuer && typeof issuer === "object" && "role" in issuer
      ? issuer.role ?? null
      : null;

  return {
    id: doc._id.toString(),
    studentId: doc.studentId.toString(),
    issuedBy: issuerId,
    issuedByName,
    issuedByRole,
    classId: doc.classId ? doc.classId.toString() : null,
    assignmentId: doc.assignmentId ? doc.assignmentId.toString() : null,
    reason: doc.reason,
    acknowledgedAt: doc.acknowledgedAt ?? null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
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

async function getWarningCountsByStudent(
  studentIds: string[]
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  const validIds = Array.from(
    new Set(studentIds.filter((id) => OBJECT_ID_REGEX.test(id)))
  );
  if (validIds.length === 0) return result;

  const rows = await StudentWarningModel.aggregate<{
    _id: mongoose.Types.ObjectId;
    count: number;
  }>([
    {
      $match: {
        studentId: { $in: validIds.map((id) => new mongoose.Types.ObjectId(id)) },
      },
    },
    { $group: { _id: "$studentId", count: { $sum: 1 } } },
  ]);

  for (const row of rows) {
    result.set(row._id.toString(), row.count);
  }
  return result;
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
      .sort({ createdAt: -1 })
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
}

/**
 * Danh sách tài khoản học sinh đã đăng ký, kèm lớp hiện tại và số cảnh cáo.
 */
export async function listRegisteredStudents(
  filters: ListStudentsQuery,
  actor?: ActorContext
): Promise<ListStudentsResult> {
  const query: Record<string, unknown> = { role: "student" };

  if (filters.status) query.status = filters.status;
  if (filters.accountTier) query.accountTier = filters.accountTier;

  if (filters.search && filters.search.trim().length > 0) {
    const searchRegex = new RegExp(escapeRegExp(filters.search.trim()), "i");
    query.$or = [{ email: searchRegex }, { fullName: searchRegex }];
  }

  if (actor?.role === "teacher") {
    const scope = await getTeacherStudentScope(actor.id);
    const andConditions: Record<string, unknown>[] = [];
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

    if (andConditions.length > 0) {
      query.$and = andConditions;
    }
  } else if (filters.unassigned) {
    // Chỉ lấy học sinh chưa thuộc bất kỳ lớp nào.
    const enrolledStudentIds = await ClassModel.distinct("students");
    query._id = { $nin: enrolledStudentIds };
  }

  const { page, limit } = filters;

  const [users, total] = await Promise.all([
    UserModel.find(query)
      .select("-passwordHash -refreshSessions -activeSessionId")
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    UserModel.countDocuments(query),
  ]);

  const userIds = users.map((user) => user._id.toString());
  const [classesByStudent, , warningCounts] = await Promise.all([
    getClassesByStudent(userIds, actor),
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
  };
}

/** Gom lớp của từng học sinh trong một truy vấn (tránh N+1). */
async function getClassesByStudent(
  studentIds: string[],
  actor?: ActorContext
): Promise<Map<string, StudentClassRef[]>> {
  const result = new Map<string, StudentClassRef[]>();
  const validIds = studentIds.filter((id) => mongoose.isValidObjectId(id));
  if (validIds.length === 0) return result;

  const classFilter: Record<string, unknown> = {
    students: { $in: validIds.map((id) => new mongoose.Types.ObjectId(id)) },
  };
  if (actor?.role === "teacher" && mongoose.isValidObjectId(actor.id)) {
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

  user.accountTier = accountTier;
  await user.save();
  invalidateAuthUserCache(userId);

  logger.info("users.tier_updated", {
    userId,
    accountTier,
    updatedBy: actor.id,
  });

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
    StudentWarningModel.deleteMany({ studentId: user._id }),
    UserModel.findByIdAndDelete(user._id),
  ]);

  invalidateAuthUserCache(userId);
  logger.info("users.deleted", { userId, deletedBy: actor.id, role: user.role });
}

export async function issueStudentWarning(
  studentId: string,
  data: IssueWarningBody,
  actor: ActorContext
): Promise<SerializedWarning> {
  const student = await UserModel.findById(studentId);
  if (!student) {
    throw new NotFoundError("Học viên không tồn tại.");
  }
  if (student.role !== "student") {
    throw new BadRequestError("VALIDATION_ERROR", "Chỉ có thể gửi cảnh cáo cho học viên.");
  }

  await assertTeacherCanManageStudent(actor, student, { allowUnassigned: false });

  if (data.classId) {
    if (!OBJECT_ID_REGEX.test(data.classId)) {
      throw new BadRequestError("VALIDATION_ERROR", "ID lớp học không hợp lệ.");
    }
    const cls = await ClassModel.findById(data.classId);
    if (!cls) {
      throw new NotFoundError("Lớp học không tồn tại.");
    }
    if (actor.role === "teacher" && cls.teacherId.toString() !== actor.id) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Không thể gắn lớp học của giáo viên khác vào cảnh cáo."
      );
    }
  }
  if (data.assignmentId) {
    if (!OBJECT_ID_REGEX.test(data.assignmentId)) {
      throw new BadRequestError("VALIDATION_ERROR", "ID bài tập không hợp lệ.");
    }
    const assignment = await AssignmentModel.findById(data.assignmentId);
    if (!assignment) {
      throw new NotFoundError("Bài tập không tồn tại.");
    }
    if (actor.role === "teacher" && assignment.teacherId.toString() !== actor.id) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Không thể gắn bài tập của giáo viên khác vào cảnh cáo."
      );
    }
  }

  const warning = await StudentWarningModel.create({
    studentId: student._id,
    issuedBy: new mongoose.Types.ObjectId(actor.id),
    classId: data.classId ? new mongoose.Types.ObjectId(data.classId) : undefined,
    assignmentId: data.assignmentId
      ? new mongoose.Types.ObjectId(data.assignmentId)
      : undefined,
    reason: data.reason.trim(),
  });

  logger.info("users.warning_issued", {
    warningId: warning._id.toString(),
    studentId,
    issuedBy: actor.id,
  });

  const populated = await StudentWarningModel.findById(warning._id).populate(
    "issuedBy",
    "fullName role"
  );
  return serializeWarning(populated ?? warning);
}

export async function listStudentWarnings(
  studentId: string,
  actor?: ActorContext
): Promise<SerializedWarning[]> {
  const exists = await UserModel.exists({ _id: studentId });
  if (!exists) {
    throw new NotFoundError("Học viên không tồn tại.");
  }

  if (actor) {
    const allowed = await canStaffViewStudent(actor, studentId);
    if (!allowed) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Giáo viên chỉ có quyền xem cảnh cáo của học viên mình phụ trách."
      );
    }
  }

  const warnings = await StudentWarningModel.find({ studentId })
    .populate("issuedBy", "fullName role")
    .sort({ createdAt: -1 });

  return warnings.map(serializeWarning);
}

export async function deleteStudentWarning(
  studentId: string,
  warningId: string,
  actor: ActorContext
): Promise<void> {
  const warning = await StudentWarningModel.findById(warningId);
  if (!warning || warning.studentId.toString() !== studentId) {
    throw new NotFoundError("Cảnh cáo không tồn tại.");
  }

  if (actor.role === "teacher") {
    if (warning.issuedBy.toString() !== actor.id) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Giáo viên chỉ có thể xoá cảnh cáo do mình phát hành."
      );
    }
    const allowed = await canStaffViewStudent(actor, studentId);
    if (!allowed) {
      throw new ForbiddenError(
        "FORBIDDEN",
        "Giáo viên chỉ có quyền xoá cảnh cáo của học viên mình phụ trách."
      );
    }
  }

  await StudentWarningModel.findByIdAndDelete(warning._id);
  logger.info("users.warning_deleted", { warningId, studentId, deletedBy: actor.id });
}

export async function getMyWarnings(
  studentId: string
): Promise<SerializedWarning[]> {
  const warnings = await StudentWarningModel.find({ studentId })
    .populate("issuedBy", "fullName role")
    .sort({ createdAt: -1 });

  return warnings.map(serializeWarning);
}

export async function acknowledgeWarning(
  warningId: string,
  studentId: string
): Promise<SerializedWarning> {
  const warning = await StudentWarningModel.findById(warningId);
  if (!warning) {
    throw new NotFoundError("Cảnh cáo không tồn tại.");
  }

  if (warning.studentId.toString() !== studentId) {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Bạn không có quyền xác nhận cảnh cáo của người khác."
    );
  }

  if (!warning.acknowledgedAt) {
    warning.acknowledgedAt = new Date();
    await warning.save();
  }

  const populated = await StudentWarningModel.findById(warning._id).populate(
    "issuedBy",
    "fullName role"
  );
  return serializeWarning(populated ?? warning);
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
