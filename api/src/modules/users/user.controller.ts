import type { Request, Response } from "express";
import { UnauthorizedError } from "../../common/errors/AppError.js";
import { requireUser } from "../../common/middlewares/auth.middleware.js";
import { sendSuccess } from "../../common/utils/response.util.js";
import { shouldHideEntranceMilestoneForStudent } from "../../common/utils/score-visibility.util.js";
import { toSafeUser } from "./user.serializer.js";
import * as userService from "./user.service.js";
import { grantProToUserOrClass } from "../billing/billing.service.js";
import type {
  ApproveUserBody,
  CreateUserBody,
  GrantProBody,
  ListStudentsQuery,
  ListUsersQuery,
  RejectUserBody,
  UpdateStudentTrackingBody,
  UpdateTeacherProfileBody,
  UpdateUserStatusBody,
  UpdateUserTierBody,
} from "./user.validation.js";

export async function getMe(req: Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) {
    throw new UnauthorizedError(
      "UNAUTHORIZED",
      "Token không hợp lệ hoặc thiếu Authorization Header."
    );
  }

  const user = await userService.getProfile(userId);
  const hideEntranceMilestone =
    user.role === "student"
      ? await shouldHideEntranceMilestoneForStudent(user._id)
      : false;
  sendSuccess(res, toSafeUser(user, { hideEntranceMilestone }));
}

export async function updateMe(req: Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) {
    throw new UnauthorizedError(
      "UNAUTHORIZED",
      "Token không hợp lệ hoặc thiếu Authorization Header."
    );
  }

  const user = await userService.updateProfile(userId, req.body);
  const hideEntranceMilestone =
    user.role === "student"
      ? await shouldHideEntranceMilestoneForStudent(user._id)
      : false;
  sendSuccess(res, toSafeUser(user, { hideEntranceMilestone }));
}

export async function adminResetPassword(req: Request, res: Response): Promise<void> {
  const userId = req.params.id as string;
  await userService.resetPassword(userId, req.body.newPassword);
  sendSuccess(res, { message: "Đặt lại mật khẩu người dùng thành công" });
}

export async function listUsers(req: Request, res: Response): Promise<void> {
  const query = req.query as unknown as ListUsersQuery;
  const result = await userService.listUsers(query);
  sendSuccess(
    res,
    result.users.map((u) => ({
      ...toSafeUser(u),
      warningCount: result.warningCounts.get(u._id.toString()) ?? 0,
    })),
    200,
    {
      page: result.page,
      limit: result.limit,
      total: result.total,
      totalPages: result.totalPages,
      summary: result.summary,
    }
  );
}

export async function listStudents(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const query = req.query as unknown as ListStudentsQuery;
  const result = await userService.listRegisteredStudents(query, {
    id: actor.id,
    role: actor.role,
    teacherMode: actor.teacherMode,
  });

  const hideTrackingForCrossClassPicker =
    Boolean(query.forClassPicker) && actor.role === "teacher";
  const isGrader = actor.role === "teacher" && actor.teacherMode === "grader";

  sendSuccess(
    res,
    result.students.map(({ user, classes, warningCount }) => {
      const safe = toSafeUser(user);
      return {
        ...safe,
        ...(hideTrackingForCrossClassPicker
          ? {
              parentPhone: null,
              tuitionFee: null,
              academicNotes: null,
              milestoneTests: [],
            }
          : {}),
        ...(isGrader
          ? {
              phone: null,
              parentPhone: null,
              tuitionFee: null,
              academicNotes: null,
            }
          : {}),
        classes,
        warningCount,
      };
    }),
    200,
    {
      page: result.page,
      limit: result.limit,
      total: result.total,
      totalPages: result.totalPages,
      upcomingExamCount: result.upcomingExamCount,
    }
  );
}

export async function createUser(req: Request, res: Response): Promise<void> {
  const body = req.body as CreateUserBody;
  const user = await userService.createUser(body);
  sendSuccess(res, toSafeUser(user), 201);
}

export async function approveUser(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const userId = req.params.id as string;
  const body = req.body as ApproveUserBody;
  const user = await userService.approveUser(userId, body, {
    id: actor.id,
    role: actor.role,
  });
  sendSuccess(res, toSafeUser(user));
}

export async function rejectUser(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const userId = req.params.id as string;
  const body = (req.body ?? {}) as RejectUserBody;
  const user = await userService.rejectUser(userId, body.reason, {
    id: actor.id,
    role: actor.role,
  });
  sendSuccess(res, toSafeUser(user));
}

export async function updateUserTier(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const userId = req.params.id as string;
  const body = req.body as UpdateUserTierBody;
  const user = await userService.updateUserTier(userId, body.accountTier, {
    id: actor.id,
    role: actor.role,
  });
  sendSuccess(res, toSafeUser(user));
}

export async function updateUserStatus(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const userId = req.params.id as string;
  const body = req.body as UpdateUserStatusBody;
  const user = await userService.updateUserStatus(userId, body.status, {
    id: actor.id,
    role: actor.role,
  });
  sendSuccess(res, toSafeUser(user));
}

export async function updateStudentTracking(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const userId = req.params.id as string;
  const body = req.body as UpdateStudentTrackingBody;
  const user = await userService.updateStudentTracking(userId, body, {
    id: actor.id,
    role: actor.role,
  });
  sendSuccess(res, toSafeUser(user));
}

export async function deleteUser(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const userId = req.params.id as string;
  await userService.deleteUser(userId, { id: actor.id, role: actor.role });
  sendSuccess(res, { message: "Đã xoá tài khoản người dùng" });
}

export async function revokeSessions(req: Request, res: Response): Promise<void> {
  const userId = req.params.id as string;
  await userService.revokeSessions(userId);
  sendSuccess(res, { message: "Đã đăng xuất người dùng khỏi mọi thiết bị" });
}

export async function getTeacherProfile(req: Request, res: Response): Promise<void> {
  const userId = req.params.id as string;
  const profile = await userService.getTeacherProfile(userId);
  sendSuccess(res, profile);
}

export async function updateTeacherProfile(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const userId = req.params.id as string;
  const body = req.body as UpdateTeacherProfileBody;
  const user = await userService.updateTeacherProfile(userId, body, actor.id);
  sendSuccess(res, toSafeUser(user));
}

export async function grantPro(req: Request, res: Response): Promise<void> {
  const actor = requireUser(req);
  const userId = req.params.id as string;
  const body = req.body as GrantProBody;
  const result = await grantProToUserOrClass(userId, body, actor.id);
  sendSuccess(res, result);
}
