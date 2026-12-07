import type { NextFunction, Request, Response } from "express";
import type { TeacherMode } from "../../modules/users/user.model.js";
import { ForbiddenError } from "../errors/AppError.js";

export function requireTeacherMode(requiredMode: TeacherMode = "full") {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (
      requiredMode === "full" &&
      req.user?.role === "teacher" &&
      req.user.teacherMode === "grader"
    ) {
      next(
        new ForbiddenError(
          "TEACHER_MODE_FORBIDDEN",
          "Tài khoản giáo viên chuyên chấm bài không có quyền truy cập chức năng này."
        )
      );
      return;
    }

    next();
  };
}
