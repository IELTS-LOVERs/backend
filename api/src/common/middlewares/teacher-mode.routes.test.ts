import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import * as graderScopeUtil from "../../common/utils/grader-scope.util.js";
import * as analyticsService from "../../modules/analytics/analytics.service.js";
import * as antiCheatService from "../../modules/anti-cheat/anti-cheat.service.js";
import * as assignmentService from "../../modules/assignments/assignment.service.js";
import * as attemptService from "../../modules/attempts/attempt.service.js";
import { signAccessToken } from "../../modules/auth/auth.service.js";
import * as classService from "../../modules/classes/class.service.js";
import * as collectionService from "../../modules/collections/collection.service.js";
import * as dashboardService from "../../modules/dashboard/dashboard.service.js";
import * as examService from "../../modules/exams/exam.service.js";
import * as mediaService from "../../modules/media/media.service.js";
import * as practiceService from "../../modules/practice/practice.service.js";
import * as questionService from "../../modules/questions/question.service.js";
import { SpeakingEvaluationModel } from "../../modules/speaking/speaking-evaluation.model.js";
import { UserModel, type IUser, type TeacherMode } from "../../modules/users/user.model.js";
import * as userService from "../../modules/users/user.service.js";
import * as warningService from "../../modules/warnings/warning.service.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

beforeEach(() => {
  invalidateAuthUserCache();
  graderScopeUtil.invalidateGraderScopeCache();
});

afterEach(() => {
  invalidateAuthUserCache();
  graderScopeUtil.invalidateGraderScopeCache();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

const usersById = new Map<string, IUser>();

function createAuthToken(
  role: "student" | "teacher" | "admin",
  teacherMode?: TeacherMode
) {
  const id = new mongoose.Types.ObjectId();
  const sessionId = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: `${role}-${teacherMode ?? "default"}-${id.toString().slice(-4)}@example.com`,
    role,
    status: "active",
    accountTier: "free",
    tokenVersion: 0,
    activeSessionId: sessionId,
    ...(role === "teacher" && teacherMode
      ? {
          teacherProfile: {
            mode: teacherMode,
            assignedClassIds: [],
            assignedStudentIds: [],
            canGradeWriting: true,
            canGradeSpeaking: true,
            canGradePaidRequests: false,
          },
        }
      : {}),
  } as unknown as IUser;

  usersById.set(id.toString(), user);

  vi.spyOn(UserModel, "findById").mockImplementation(((queryId: unknown) => {
    const found = usersById.get(String(queryId)) ?? user;
    return {
      select: vi.fn().mockImplementation(() => {
        const res = Promise.resolve(found) as Promise<IUser> & {
          lean: () => Promise<IUser>;
        };
        res.lean = vi.fn().mockResolvedValue(found);
        return res;
      }),
    };
  }) as never);

  return { id: id.toString(), user, token: signAccessToken(user, sessionId) };
}

async function expectGraderForbidden(
  method: string,
  path: string,
  token: string,
  body?: unknown
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json()) as { success: boolean; error?: { code?: string } };
  expect(res.status, `${method} ${path} should return 403`).toBe(403);
  expect(json.error?.code, `${method} ${path} should return TEACHER_MODE_FORBIDDEN`).toBe(
    "TEACHER_MODE_FORBIDDEN"
  );
}

describe("Teacher Mode Router RBAC Audit (P1-M2)", () => {
  const oid = () => new mongoose.Types.ObjectId().toString();

  it("blocks grader on exam authoring/read endpoints while allowing student on GET /exams and GET /exams/:id", async () => {
    const { token: graderToken } = createAuthToken("teacher", "grader");
    const { token: studentToken } = createAuthToken("student");
    const { token: fullToken } = createAuthToken("teacher", "full");
    const examId = oid();

    await expectGraderForbidden("GET", "/api/exams", graderToken);
    await expectGraderForbidden("GET", `/api/exams/${examId}`, graderToken);
    await expectGraderForbidden("POST", "/api/exams", graderToken, {
      title: "Test",
      durationMinutes: 60,
    });
    await expectGraderForbidden("PATCH", `/api/exams/${examId}/publish`, graderToken);
    await expectGraderForbidden("DELETE", `/api/exams/${examId}`, graderToken);

    vi.spyOn(examService, "list").mockResolvedValue({
      exams: [],
      page: 1,
      limit: 20,
      total: 0,
      totalPages: 1,
    } as never);
    vi.spyOn(examService, "getById").mockResolvedValue({
      id: examId,
      title: "Public Exam",
    } as never);

    const studentList = await fetch(`${baseUrl}/api/exams`, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    expect(studentList.status).toBe(200);

    const studentDetail = await fetch(`${baseUrl}/api/exams/${examId}`, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    expect(studentDetail.status).toBe(200);

    const fullList = await fetch(`${baseUrl}/api/exams`, {
      headers: { Authorization: `Bearer ${fullToken}` },
    });
    expect(fullList.status).toBe(200);
  });

  it("blocks grader on all question bank routes while allowing full teacher", async () => {
    const { token: graderToken } = createAuthToken("teacher", "grader");
    const { token: fullToken } = createAuthToken("teacher", "full");
    const qId = oid();

    await expectGraderForbidden("GET", "/api/questions", graderToken);
    await expectGraderForbidden("GET", `/api/questions/${qId}`, graderToken);
    await expectGraderForbidden("POST", "/api/questions", graderToken, {});
    await expectGraderForbidden("PUT", `/api/questions/${qId}`, graderToken, {});
    await expectGraderForbidden("DELETE", `/api/questions/${qId}`, graderToken);

    vi.spyOn(questionService, "list").mockResolvedValueOnce({
      questions: [],
      page: 1,
      limit: 20,
      total: 0,
      totalPages: 1,
    } as never);
    const fullRes = await fetch(`${baseUrl}/api/questions`, {
      headers: { Authorization: `Bearer ${fullToken}` },
    });
    expect(fullRes.status).toBe(200);
  });

  it("blocks grader on collection routes while allowing student on GET /, /tree, and /:id", async () => {
    const { token: graderToken } = createAuthToken("teacher", "grader");
    const { token: studentToken } = createAuthToken("student");
    const colId = oid();

    await expectGraderForbidden("GET", "/api/collections", graderToken);
    await expectGraderForbidden("GET", "/api/collections/tree", graderToken);
    await expectGraderForbidden("GET", `/api/collections/${colId}`, graderToken);
    await expectGraderForbidden("POST", "/api/collections", graderToken, { name: "Col" });
    await expectGraderForbidden("DELETE", `/api/collections/${colId}`, graderToken);

    vi.spyOn(collectionService, "listCollections").mockResolvedValueOnce({
      collections: [],
      page: 1,
      limit: 20,
      total: 0,
      totalPages: 1,
    } as never);
    vi.spyOn(collectionService, "getCollectionTree").mockResolvedValueOnce([] as never);
    vi.spyOn(collectionService, "getCollectionDetail").mockResolvedValueOnce({
      id: colId,
      name: "Col",
    } as never);

    expect(
      (
        await fetch(`${baseUrl}/api/collections`, {
          headers: { Authorization: `Bearer ${studentToken}` },
        })
      ).status
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/api/collections/tree`, {
          headers: { Authorization: `Bearer ${studentToken}` },
        })
      ).status
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/api/collections/${colId}`, {
          headers: { Authorization: `Bearer ${studentToken}` },
        })
      ).status
    ).toBe(200);
  });

  it("blocks grader on media GET /, POST /presign, DELETE /:id ONLY while allowing /avatar/presign and /:id/confirm", async () => {
    const { token: graderToken } = createAuthToken("teacher", "grader");
    const mediaId = oid();

    await expectGraderForbidden("GET", "/api/media", graderToken);
    await expectGraderForbidden("POST", "/api/media/presign", graderToken, {
      filename: "x.png",
      mimeType: "image/png",
      type: "image",
      size: 100,
    });
    await expectGraderForbidden("DELETE", `/api/media/${mediaId}`, graderToken);

    vi.spyOn(mediaService, "createAvatarPresignedUpload").mockResolvedValueOnce({
      mediaId,
      uploadUrl: "https://minio.example/put",
      url: "https://minio.example/get",
      key: "avatars/x.png",
    } as never);
    vi.spyOn(mediaService, "confirmUpload").mockResolvedValueOnce({
      id: mediaId,
      status: "confirmed",
    } as never);

    const avatarRes = await fetch(`${baseUrl}/api/media/avatar/presign`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${graderToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filename: "avatar.png",
        mimeType: "image/png",
        size: 1024,
      }),
    });
    expect(avatarRes.status).toBe(200);

    const confirmRes = await fetch(`${baseUrl}/api/media/${mediaId}/confirm`, {
      method: "POST",
      headers: { Authorization: `Bearer ${graderToken}` },
    });
    expect(confirmRes.status).toBe(200);
  });

  it("blocks grader on teacher assignment management routes", async () => {
    const { token: graderToken } = createAuthToken("teacher", "grader");
    const { token: fullToken } = createAuthToken("teacher", "full");
    const assignmentId = oid();

    await expectGraderForbidden("GET", "/api/assignments", graderToken);
    await expectGraderForbidden("POST", "/api/assignments", graderToken, {});
    await expectGraderForbidden("POST", "/api/assignments/bulk", graderToken, {});
    await expectGraderForbidden("GET", `/api/assignments/${assignmentId}`, graderToken);
    await expectGraderForbidden("GET", `/api/assignments/${assignmentId}/export`, graderToken);
    await expectGraderForbidden("GET", `/api/assignments/${assignmentId}/progress`, graderToken);
    await expectGraderForbidden("PATCH", `/api/assignments/${assignmentId}`, graderToken, {});
    await expectGraderForbidden("DELETE", `/api/assignments/${assignmentId}`, graderToken);

    vi.spyOn(assignmentService, "getAssignmentsForTeacher").mockResolvedValueOnce({
      assignments: [],
      meta: {
        page: 1,
        limit: 20,
        total: 0,
        totalPages: 1,
      },
    } as never);
    const fullRes = await fetch(`${baseUrl}/api/assignments`, {
      headers: { Authorization: `Bearer ${fullToken}` },
    });
    expect(fullRes.status).toBe(200);
  });

  it("blocks grader on class write and weekly report routes while allowing GET /classes and GET /classes/:id", async () => {
    const { id: graderId, token: graderToken } = createAuthToken("teacher", "grader");
    const classId = oid();
    const studentId = oid();

    await expectGraderForbidden("POST", "/api/classes", graderToken, { name: "New" });
    await expectGraderForbidden("PATCH", `/api/classes/${classId}`, graderToken, { name: "X" });
    await expectGraderForbidden("DELETE", `/api/classes/${classId}`, graderToken);
    await expectGraderForbidden("POST", `/api/classes/${classId}/students`, graderToken, {
      email: "a@b.com",
    });
    await expectGraderForbidden("POST", `/api/classes/${classId}/students/batch`, graderToken, {
      studentIds: [studentId],
    });
    await expectGraderForbidden(
      "DELETE",
      `/api/classes/${classId}/students/${studentId}`,
      graderToken
    );
    await expectGraderForbidden("GET", `/api/classes/${classId}/reports/weekly`, graderToken);
    await expectGraderForbidden("GET", `/api/classes/${classId}/reports/weekly.csv`, graderToken);
    await expectGraderForbidden(
      "GET",
      `/api/classes/${classId}/reports/weekly/students/${studentId}`,
      graderToken
    );

    const listSpy = vi.spyOn(classService, "getClassesByUser").mockResolvedValueOnce([] as never);
    const detailSpy = vi.spyOn(classService, "getClassDetail").mockResolvedValueOnce({
      id: classId,
      name: "Class A",
      code: "CLSA01",
      description: null,
      studentsCount: 0,
      teacher: { id: oid(), fullName: "Teacher" },
      students: [],
    } as never);

    const listRes = await fetch(`${baseUrl}/api/classes`, {
      headers: { Authorization: `Bearer ${graderToken}` },
    });
    expect(listRes.status).toBe(200);
    expect(listSpy).toHaveBeenCalledWith(graderId, "teacher", "grader");

    const detailRes = await fetch(`${baseUrl}/api/classes/${classId}`, {
      headers: { Authorization: `Bearer ${graderToken}` },
    });
    expect(detailRes.status).toBe(200);
    expect(detailSpy).toHaveBeenCalledWith(classId, graderId, "teacher", "grader");
  });

  it("enforces user.routes.ts RBAC: mounts admin teacher-profile routes, blocks grader on 9 write/warning routes, keeps /me and /students open", async () => {
    const { token: graderToken } = createAuthToken("teacher", "grader");
    const { token: fullToken } = createAuthToken("teacher", "full");
    const { id: adminId, token: adminToken } = createAuthToken("admin");
    const targetId = oid();
    const warningId = oid();

    await expectGraderForbidden("POST", `/api/users/${targetId}/approve`, graderToken, {});
    await expectGraderForbidden("POST", `/api/users/${targetId}/reject`, graderToken, {});
    await expectGraderForbidden("PATCH", `/api/users/${targetId}/tier`, graderToken, {
      accountTier: "premium",
    });
    await expectGraderForbidden("PATCH", `/api/users/${targetId}/status`, graderToken, {
      status: "inactive",
    });
    await expectGraderForbidden("PATCH", `/api/users/${targetId}/tracking`, graderToken, {});
    await expectGraderForbidden("DELETE", `/api/users/${targetId}`, graderToken);
    await expectGraderForbidden("POST", `/api/users/${targetId}/warnings`, graderToken, {
      reason: "Test",
    });
    await expectGraderForbidden("GET", `/api/users/${targetId}/warnings`, graderToken);
    await expectGraderForbidden(
      "DELETE",
      `/api/users/${targetId}/warnings/${warningId}`,
      graderToken
    );

    vi.spyOn(userService, "getProfile").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      email: "g@example.com",
      fullName: "Grader",
      role: "teacher",
      status: "active",
      accountTier: "premium",
      teacherProfile: {
        mode: "grader",
        assignedClassIds: [],
        assignedStudentIds: [],
        canGradeWriting: true,
        canGradeSpeaking: true,
      },
    } as never);
    const meRes = await fetch(`${baseUrl}/api/users/me`, {
      headers: { Authorization: `Bearer ${graderToken}` },
    });
    expect(meRes.status).toBe(200);

    vi.spyOn(userService, "listRegisteredStudents").mockResolvedValueOnce({
      students: [],
      page: 1,
      limit: 20,
      total: 0,
      totalPages: 1,
      upcomingExamCount: 0,
    } as never);
    const studentsRes = await fetch(`${baseUrl}/api/users/students`, {
      headers: { Authorization: `Bearer ${graderToken}` },
    });
    expect(studentsRes.status).toBe(200);

    // teacher-profile routes are admin-only
    const nonAdminGet = await fetch(`${baseUrl}/api/users/${targetId}/teacher-profile`, {
      headers: { Authorization: `Bearer ${fullToken}` },
    });
    expect(nonAdminGet.status).toBe(403);

    const getProfileSpy = vi.spyOn(userService, "getTeacherProfile").mockResolvedValueOnce({
      mode: "grader",
      assignedClassIds: [],
      assignedStudentIds: [],
      assignedClasses: [],
      assignedStudents: [],
      canGradeWriting: true,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    } as never);
    const adminGet = await fetch(`${baseUrl}/api/users/${targetId}/teacher-profile`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminGet.status).toBe(200);
    expect(getProfileSpy).toHaveBeenCalledWith(targetId);

    const updateProfileSpy = vi
      .spyOn(userService, "updateTeacherProfile")
      .mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(targetId),
        email: "t@example.com",
        fullName: "Teacher",
        role: "teacher",
        status: "active",
        accountTier: "premium",
        teacherProfile: {
          mode: "grader",
          assignedClassIds: [],
          assignedStudentIds: [],
          canGradeWriting: true,
          canGradeSpeaking: false,
        },
      } as never);
    const adminPatch = await fetch(`${baseUrl}/api/users/${targetId}/teacher-profile`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ mode: "grader", canGradeSpeaking: false }),
    });
    expect(adminPatch.status).toBe(200);
    expect(updateProfileSpy).toHaveBeenCalledWith(
      targetId,
      { mode: "grader", canGradeSpeaking: false },
      adminId
    );
    void warningService;
    void practiceService;
  });

  it("blocks grader on dashboard /teacher and /materials-summary while allowing full teacher", async () => {
    const { token: graderToken } = createAuthToken("teacher", "grader");
    const { token: fullToken } = createAuthToken("teacher", "full");

    await expectGraderForbidden("GET", "/api/dashboard/teacher", graderToken);
    await expectGraderForbidden("GET", "/api/dashboard/materials-summary", graderToken);

    vi.spyOn(dashboardService, "getTeacherDashboard").mockResolvedValueOnce({
      totalClasses: 0,
      totalStudents: 0,
      pendingGradingCount: 0,
      averageScore: null,
      recentSubmissions: [],
    } as never);
    const fullRes = await fetch(`${baseUrl}/api/dashboard/teacher`, {
      headers: { Authorization: `Bearer ${fullToken}` },
    });
    expect(fullRes.status).toBe(200);
  });

  it("blocks grader on analytics /exams/:id while propagating teacherMode on /classes/:id and /student/progress", async () => {
    const { id: graderId, token: graderToken } = createAuthToken("teacher", "grader");
    const examId = oid();
    const classId = oid();
    const studentId = oid();

    await expectGraderForbidden("GET", `/api/analytics/exams/${examId}`, graderToken);

    const classSpy = vi
      .spyOn(analyticsService, "getClassAnalytics")
      .mockResolvedValueOnce({ class: { id: classId, name: "A", code: "A" } } as never);
    const progressSpy = vi
      .spyOn(analyticsService, "getStudentProgress")
      .mockResolvedValueOnce({ studentId } as never);

    const clsRes = await fetch(`${baseUrl}/api/analytics/classes/${classId}`, {
      headers: { Authorization: `Bearer ${graderToken}` },
    });
    expect(clsRes.status).toBe(200);
    expect(classSpy).toHaveBeenCalledWith(classId, graderId, "teacher", "all", "grader");

    const progRes = await fetch(
      `${baseUrl}/api/analytics/student/progress?studentId=${studentId}`,
      {
        headers: { Authorization: `Bearer ${graderToken}` },
      }
    );
    expect(progRes.status).toBe(200);
    expect(progressSpy).toHaveBeenCalledWith(
      { id: graderId, role: "teacher", teacherMode: "grader" },
      { studentId, limit: 100 }
    );
  });

  it("propagates teacherMode in attempt routes (/submissions, /:id/result, /:id/review, /:id/events)", async () => {
    const { id: graderId, token: graderToken } = createAuthToken("teacher", "grader");
    const attemptId = oid();

    const subSpy = vi.spyOn(attemptService, "listSubmissions").mockResolvedValueOnce({
      items: [],
      page: 1,
      limit: 20,
      total: 0,
      totalPages: 1,
    });
    const resSpy = vi.spyOn(attemptService, "getAttemptResult").mockResolvedValueOnce({
      attemptId,
    } as never);
    const revSpy = vi.spyOn(attemptService, "getAttemptReview").mockResolvedValueOnce({
      attemptId,
    } as never);
    const evtSpy = vi.spyOn(antiCheatService, "getAttemptEvents").mockResolvedValueOnce({
      attemptId,
      suspicious: false,
      summary: {
        totalEvents: 0,
        tabSwitchOrBlur: 0,
        fullscreenExit: 0,
        paste: 0,
        copy: 0,
        cut: 0,
        reload: 0,
        contextMenu: 0,
        interruption: 0,
        suspicious: false,
      },
      events: [],
    });

    expect(
      (
        await fetch(`${baseUrl}/api/attempts/submissions`, {
          headers: { Authorization: `Bearer ${graderToken}` },
        })
      ).status
    ).toBe(200);
    expect(subSpy).toHaveBeenCalledWith(
      { id: graderId, role: "teacher", teacherMode: "grader" },
      expect.any(Object)
    );

    expect(
      (
        await fetch(`${baseUrl}/api/attempts/${attemptId}/result`, {
          headers: { Authorization: `Bearer ${graderToken}` },
        })
      ).status
    ).toBe(200);
    expect(resSpy).toHaveBeenCalledWith(attemptId, {
      id: graderId,
      role: "teacher",
      accountTier: "free",
      teacherMode: "grader",
    });

    expect(
      (
        await fetch(`${baseUrl}/api/attempts/${attemptId}/review`, {
          headers: { Authorization: `Bearer ${graderToken}` },
        })
      ).status
    ).toBe(200);
    expect(revSpy).toHaveBeenCalledWith(attemptId, {
      id: graderId,
      role: "teacher",
      accountTier: "free",
      teacherMode: "grader",
    });

    expect(
      (
        await fetch(`${baseUrl}/api/attempts/${attemptId}/events`, {
          headers: { Authorization: `Bearer ${graderToken}` },
        })
      ).status
    ).toBe(200);
    expect(evtSpy).toHaveBeenCalledWith(
      attemptId,
      expect.objectContaining({
        id: graderId,
        role: "teacher",
        teacherMode: "grader",
      })
    );
  });

  it("enforces canGradeSpeaking and scope for grader on speaking-evaluations routes", async () => {
    const { token: graderToken } = createAuthToken("teacher", "grader");
    const studentId = new mongoose.Types.ObjectId();

    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValueOnce({
      mode: "grader",
      studentIds: [studentId],
      classIds: [],
      canGradeWriting: true,
      canGradeSpeaking: false,
      canGradePaidRequests: false,
    });

    const deniedRes = await fetch(`${baseUrl}/api/speaking-evaluations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${graderToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        studentId: studentId.toString(),
        overallBand: 6.5,
      }),
    });
    expect(deniedRes.status).toBe(403);

    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValueOnce({
      mode: "grader",
      studentIds: [studentId],
      classIds: [],
      canGradeWriting: true,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    });
    vi.spyOn(SpeakingEvaluationModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValue({
        skip: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            lean: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
    } as never);
    vi.spyOn(SpeakingEvaluationModel, "countDocuments").mockResolvedValueOnce(0 as never);

    const allowedList = await fetch(`${baseUrl}/api/speaking-evaluations`, {
      headers: { Authorization: `Bearer ${graderToken}` },
    });
    expect(allowedList.status).toBe(200);
  });
});
