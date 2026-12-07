import type { Request, Response } from "express";
import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listStudents } from "./user.controller.js";
import * as userService from "./user.service.js";
import type { IUser } from "./user.model.js";

function makeRes() {
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  return { res: { status, json } as unknown as Response, status, json };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("user.controller listStudents PII stripping for grader", () => {
  it("strips phone, parentPhone, tuitionFee, and academicNotes for teacherMode='grader' while preserving them for full teacher and admin", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const now = new Date();
    const studentDoc = {
      _id: studentId,
      email: "student@example.com",
      fullName: "Nguyen Van A",
      phone: "0901234567",
      parentPhone: "0907654321",
      tuitionFee: "15,000,000 VND",
      academicNotes: "Học phí đóng theo kỳ",
      role: "student",
      status: "active",
      accountTier: "free",
      milestoneTests: [],
      createdAt: now,
      updatedAt: now,
    } as unknown as IUser;

    vi.spyOn(userService, "listRegisteredStudents").mockResolvedValue({
      students: [
        {
          user: studentDoc,
          classes: [{ id: "c1", name: "IELTS 6.5", code: "C1" }],
          warningCount: 1,
        },
      ],
      page: 1,
      limit: 20,
      total: 1,
      totalPages: 1,
      upcomingExamCount: 0,
    });

    // 1. Grader -> strips sensitive PII / financial / academic notes
    const graderReq = {
      user: {
        id: "grader-1",
        role: "teacher",
        email: "grader@example.com",
        teacherMode: "grader",
      },
      query: { page: 1, limit: 20, unassigned: false },
    } as unknown as Request;
    const graderRes = makeRes();

    await listStudents(graderReq, graderRes.res);

    expect(graderRes.status).toHaveBeenCalledWith(200);
    const graderBody = graderRes.json.mock.calls[0][0] as {
      data: Array<Record<string, unknown>>;
    };
    expect(graderBody.data).toHaveLength(1);
    expect(graderBody.data[0].fullName).toBe("Nguyen Van A");
    expect(graderBody.data[0].phone).toBeNull();
    expect(graderBody.data[0].parentPhone).toBeNull();
    expect(graderBody.data[0].tuitionFee).toBeNull();
    expect(graderBody.data[0].academicNotes).toBeNull();

    // 2. Full teacher -> preserves fields
    const fullReq = {
      user: {
        id: "teacher-1",
        role: "teacher",
        email: "full@example.com",
        teacherMode: "full",
      },
      query: { page: 1, limit: 20, unassigned: false },
    } as unknown as Request;
    const fullRes = makeRes();

    await listStudents(fullReq, fullRes.res);

    const fullBody = fullRes.json.mock.calls[0][0] as {
      data: Array<Record<string, unknown>>;
    };
    expect(fullBody.data[0].phone).toBe("0901234567");
    expect(fullBody.data[0].parentPhone).toBe("0907654321");
    expect(fullBody.data[0].tuitionFee).toBe("15,000,000 VND");
    expect(fullBody.data[0].academicNotes).toBe("Học phí đóng theo kỳ");

    // 3. Admin -> preserves fields
    const adminReq = {
      user: {
        id: "admin-1",
        role: "admin",
        email: "admin@example.com",
      },
      query: { page: 1, limit: 20, unassigned: false },
    } as unknown as Request;
    const adminRes = makeRes();

    await listStudents(adminReq, adminRes.res);

    const adminBody = adminRes.json.mock.calls[0][0] as {
      data: Array<Record<string, unknown>>;
    };
    expect(adminBody.data[0].phone).toBe("0901234567");
    expect(adminBody.data[0].parentPhone).toBe("0907654321");
    expect(adminBody.data[0].tuitionFee).toBe("15,000,000 VND");
    expect(adminBody.data[0].academicNotes).toBe("Học phí đóng theo kỳ");
  });
});
