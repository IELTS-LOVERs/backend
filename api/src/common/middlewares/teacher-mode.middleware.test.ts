import type { NextFunction, Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "../errors/AppError.js";
import { requireTeacherMode } from "./teacher-mode.middleware.js";

function invokeMiddleware(user: Request["user"]) {
  const middleware = requireTeacherMode("full");
  const req = { user } as Request;
  const res = {} as Response;
  const next = vi.fn() as unknown as NextFunction;
  middleware(req, res, next);
  return next as unknown as ReturnType<typeof vi.fn>;
}

describe("requireTeacherMode('full')", () => {
  it("blocks teacher with teacherMode='grader' using 403 TEACHER_MODE_FORBIDDEN", () => {
    const next = invokeMiddleware({
      id: "t1",
      role: "teacher",
      email: "grader@example.com",
      teacherMode: "grader",
    });

    expect(next).toHaveBeenCalledTimes(1);
    const err = next.mock.calls[0][0] as ForbiddenError;
    expect(err).toBeInstanceOf(ForbiddenError);
    expect(err.statusCode).toBe(403);
    expect(err.errorCode).toBe("TEACHER_MODE_FORBIDDEN");
  });

  it("allows teacher with teacherMode='full' or undefined teacherMode (legacy)", () => {
    const fullNext = invokeMiddleware({
      id: "t2",
      role: "teacher",
      email: "full@example.com",
      teacherMode: "full",
    });
    expect(fullNext).toHaveBeenCalledWith();

    const legacyNext = invokeMiddleware({
      id: "t3",
      role: "teacher",
      email: "legacy@example.com",
    });
    expect(legacyNext).toHaveBeenCalledWith();
  });

  it("allows admin and student on shared endpoints", () => {
    const adminNext = invokeMiddleware({
      id: "a1",
      role: "admin",
      email: "admin@example.com",
    });
    expect(adminNext).toHaveBeenCalledWith();

    const studentNext = invokeMiddleware({
      id: "s1",
      role: "student",
      email: "student@example.com",
    });
    expect(studentNext).toHaveBeenCalledWith();
  });

  it("calls next() without error when req.user is absent (downstream/rbac handles auth)", () => {
    const next = invokeMiddleware(undefined);
    expect(next).toHaveBeenCalledWith();
  });
});
