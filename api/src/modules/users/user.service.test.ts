import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { ClassModel } from "../classes/class.model.js";
import { MediaModel } from "../media/media.model.js";
import { SubscriptionModel } from "../billing/subscription.model.js";
import { StudentWarningModel } from "../warnings/warning.model.js";
import { UserModel, type IUser } from "./user.model.js";
import { toSafeUser } from "./user.serializer.js";
import {
  acknowledgeWarning,
  approveUser,
  createUser,
  deleteStudentWarning,
  deleteUser,
  getProfile,
  getTeacherProfile,
  issueStudentWarning,
  listRegisteredStudents,
  listStudentWarnings,
  listUsers,
  rejectUser,
  revokeSessions,
  updateProfile,
  updateTeacherProfile,
  updateUserStatus,
  updateUserTier,
} from "./user.service.js";
import * as authMiddleware from "../../common/middlewares/auth.middleware.js";
import * as graderScopeUtil from "../../common/utils/grader-scope.util.js";

describe("toSafeUser", () => {
  it("serializes user document to safe user payload without passwordHash", () => {
    const avatarId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const now = new Date();

    const mockUser = {
      _id: userId,
      email: "student@example.com",
      passwordHash: "secret-hash-that-must-never-leak",
      fullName: "Nguyen Van A",
      phone: "0901234567",
      role: "student",
      targetBand: 7.0,
      status: "active",
      avatarMediaId: avatarId,
      createdAt: now,
      updatedAt: now,
    } as unknown as IUser;

    const safe = toSafeUser(mockUser);

    expect(safe.id).toBe(userId.toString());
    expect(safe.email).toBe("student@example.com");
    expect(safe.fullName).toBe("Nguyen Van A");
    expect(safe.phone).toBe("0901234567");
    expect(safe.role).toBe("student");
    expect(safe.targetBand).toBe(7.0);
    expect(safe.status).toBe("active");
    expect(safe.avatarMediaId).toBe(avatarId.toString());
    expect(safe.proExpiresAt).toBeNull();
    expect(safe.proTrialEndsAt).toBeNull();
    expect(safe.gradingCredits).toBe(0);
    expect(safe.hasGoogleLinked).toBe(false);
    expect((safe as unknown as Record<string, unknown>).passwordHash).toBeUndefined();
  });

  it("serializes proExpiresAt, proTrialEndsAt, gradingCredits, and hasGoogleLinked when present", () => {
    const proExpiresAt = new Date("2027-02-01T00:00:00.000Z");
    const proTrialEndsAt = new Date("2026-12-25T00:00:00.000Z");
    const safe = toSafeUser({
      _id: new mongoose.Types.ObjectId(),
      email: "google@example.com",
      fullName: "Google User",
      role: "student",
      status: "active",
      accountTier: "premium",
      googleSub: "google-sub-123",
      proExpiresAt,
      proTrialEndsAt,
      gradingCredits: 5,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as IUser);

    expect(safe.proExpiresAt).toEqual(proExpiresAt);
    expect(safe.proTrialEndsAt).toEqual(proTrialEndsAt);
    expect(safe.gradingCredits).toBe(5);
    expect(safe.hasGoogleLinked).toBe(true);
    expect((safe as unknown as Record<string, unknown>).googleSub).toBeUndefined();
  });

  it("handles optional fields with null defaults", () => {
    const userId = new mongoose.Types.ObjectId();
    const now = new Date();

    const mockUser = {
      _id: userId,
      email: "teacher@example.com",
      fullName: "Teacher Tran",
      role: "teacher",
      status: "active",
      createdAt: now,
      updatedAt: now,
    } as unknown as IUser;

    const safe = toSafeUser(mockUser);

    expect(safe.phone).toBeNull();
    expect(safe.targetBand).toBeNull();
    expect(safe.avatarMediaId).toBeNull();
    expect((safe as { teacherProfile?: unknown }).teacherProfile).toEqual({
      mode: "full",
      assignedClassIds: [],
      assignedStudentIds: [],
      canGradeWriting: true,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
      updatedAt: null,
    });
  });

  it("omits teacherProfile for non-teacher roles and serializes ObjectIds for grader teacher", () => {
    const now = new Date();
    const classId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();

    const studentSafe = toSafeUser({
      _id: new mongoose.Types.ObjectId(),
      email: "s@example.com",
      fullName: "Student",
      role: "student",
      status: "active",
      createdAt: now,
      updatedAt: now,
    } as unknown as IUser);
    expect("teacherProfile" in studentSafe).toBe(false);

    const graderSafe = toSafeUser({
      _id: new mongoose.Types.ObjectId(),
      email: "g@example.com",
      fullName: "Grader",
      role: "teacher",
      status: "active",
      teacherProfile: {
        mode: "grader",
        assignedClassIds: [classId],
        assignedStudentIds: [studentId],
        canGradeWriting: true,
        canGradeSpeaking: false,
        canGradePaidRequests: true,
        updatedAt: now,
      },
      createdAt: now,
      updatedAt: now,
    } as unknown as IUser);

    expect((graderSafe as { teacherProfile?: unknown }).teacherProfile).toEqual({
      mode: "grader",
      assignedClassIds: [classId.toString()],
      assignedStudentIds: [studentId.toString()],
      canGradeWriting: true,
      canGradeSpeaking: false,
      canGradePaidRequests: true,
      updatedAt: now,
    });
  });
});

describe("getProfile & updateProfile (BE-MED-09)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("excludes passwordHash, refreshSessions and activeSessionId in getProfile", async () => {
    const userId = new mongoose.Types.ObjectId();
    const selectMock = vi.fn().mockResolvedValue({
      _id: userId,
      email: "s@example.com",
      fullName: "Student",
    });
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: selectMock,
    } as never);

    await getProfile(userId.toString());
    expect(selectMock).toHaveBeenCalledWith(
      "-passwordHash -refreshSessions -activeSessionId"
    );
  });

  it("updates user fields and excludes sensitive session fields in returned document", async () => {
    const userId = new mongoose.Types.ObjectId();
    const avatarId = new mongoose.Types.ObjectId();
    const selectMock = vi.fn().mockResolvedValue({
      _id: userId,
      fullName: "New Name",
      phone: "0987654321",
      targetBand: 7.5,
      avatarMediaId: avatarId,
    });
    const mockUser = {
      _id: userId,
      fullName: "Old Name",
      phone: "0123456789",
      targetBand: 6.0,
      avatarMediaId: undefined as mongoose.Types.ObjectId | undefined,
      save: vi.fn(),
      select: selectMock,
    };

    vi.spyOn(UserModel, "findById").mockReturnValue(mockUser as never);
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: avatarId,
      type: "image",
      uploadedBy: userId,
    } as never);
    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([]),
      }),
    } as never);

    const result = await updateProfile(userId.toString(), {
      fullName: "New Name",
      phone: "0987654321",
      targetBand: 7.5,
      avatarMediaId: avatarId.toString(),
    });

    expect(mockUser.fullName).toBe("New Name");
    expect(mockUser.phone).toBe("0987654321");
    expect(mockUser.targetBand).toBe(7.5);
    expect(mockUser.avatarMediaId?.toString()).toBe(avatarId.toString());
    expect(mockUser.save).toHaveBeenCalled();
    expect(selectMock).toHaveBeenCalledWith(
      "-passwordHash -refreshSessions -activeSessionId"
    );
    expect(result.fullName).toBe("New Name");
    expect((result as unknown as Record<string, unknown>).passwordHash).toBeUndefined();
  });

  it("clears nullable phone/targetBand/avatarMediaId and blocks foreign avatar media", async () => {
    const userId = new mongoose.Types.ObjectId();
    const otherUserId = new mongoose.Types.ObjectId();
    const foreignAvatarId = new mongoose.Types.ObjectId();

    const doc = {
      _id: userId,
      fullName: "Student A",
      phone: "0909000111",
      targetBand: 7.0,
      avatarMediaId: new mongoose.Types.ObjectId(),
      save: vi.fn(),
      select: vi.fn().mockResolvedValue({
        _id: userId,
        fullName: "Student A",
        phone: undefined,
        targetBand: undefined,
        avatarMediaId: undefined,
      }),
    };
    vi.spyOn(UserModel, "findById").mockReturnValue(doc as never);

    const updated = await updateProfile(userId.toString(), {
      phone: null,
      targetBand: null,
      avatarMediaId: null,
    });
    expect(doc.phone).toBeUndefined();
    expect(doc.targetBand).toBeUndefined();
    expect(doc.avatarMediaId).toBeUndefined();
    expect(updated.fullName).toBe("Student A");

    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: foreignAvatarId,
      type: "image",
      uploadedBy: otherUserId,
    } as never);
    await expect(
      updateProfile(userId.toString(), { avatarMediaId: foreignAvatarId.toString() })
    ).rejects.toThrow(ForbiddenError);
  });
});

describe("admin user management", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("filters users by role, status and search term and returns global summary", async () => {
    let capturedQuery: Record<string, unknown> | undefined;
    const mockFind = {
      select: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([{ _id: "u1" }]),
    };
    vi.spyOn(UserModel, "find").mockImplementationOnce((query) => {
      capturedQuery = query as Record<string, unknown>;
      return mockFind as never;
    });
    vi.spyOn(UserModel, "countDocuments").mockResolvedValueOnce(1 as never);
    vi.spyOn(UserModel, "aggregate").mockResolvedValueOnce([
      { _id: { role: "student", status: "pending" }, count: 3 },
      { _id: { role: "student", status: "active" }, count: 10 },
      { _id: { role: "teacher", status: "active" }, count: 2 },
      { _id: { role: "student", status: "suspended" }, count: 1 },
      { _id: { role: "admin", status: "active" }, count: 1 },
    ] as never);

    const result = await listUsers({
      role: "teacher",
      status: "active",
      search: "an",
      page: 1,
      limit: 20,
    });

    expect(capturedQuery?.role).toBe("teacher");
    expect(capturedQuery?.status).toBe("active");
    expect(capturedQuery?.$or).toBeDefined();
    expect(mockFind.select).toHaveBeenCalledWith(
      "-passwordHash -refreshSessions -activeSessionId"
    );
    expect(result.users).toHaveLength(1);
    expect(result.totalPages).toBe(1);
    expect(result.summary).toEqual({
      total: 17,
      byRole: { student: 14, teacher: 2, admin: 1 },
      byStatus: { pending: 3, active: 13, inactive: 0, suspended: 1, rejected: 0 },
    });
  });

  it("escapes regex metacharacters in the search term (FIX-21)", async () => {
    let capturedQuery: Record<string, unknown> | undefined;
    const mockFind = {
      select: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([]),
    };
    vi.spyOn(UserModel, "find").mockImplementationOnce((query) => {
      capturedQuery = query as Record<string, unknown>;
      return mockFind as never;
    });
    vi.spyOn(UserModel, "countDocuments").mockResolvedValueOnce(0 as never);
    vi.spyOn(UserModel, "aggregate").mockResolvedValueOnce([] as never);

    await expect(listUsers({ search: "[", page: 1, limit: 20 })).resolves.toBeDefined();

    const or = capturedQuery?.$or as Array<{ email: RegExp }>;
    expect(or[0].email).toBeInstanceOf(RegExp);
    expect(or[0].email.source).toBe("\\[");
  });

  it("does not throw on catastrophic-looking patterns (FIX-21)", async () => {
    const mockFind = {
      select: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([]),
    };
    vi.spyOn(UserModel, "find").mockImplementationOnce(() => mockFind as never);
    vi.spyOn(UserModel, "countDocuments").mockResolvedValueOnce(0 as never);
    vi.spyOn(UserModel, "aggregate").mockResolvedValueOnce([] as never);

    await expect(
      listUsers({ search: "(a+)+$", page: 1, limit: 20 })
    ).resolves.toBeDefined();
  });

  it("rejects a duplicate email when creating a user", async () => {
    vi.spyOn(UserModel, "findOne").mockResolvedValueOnce({ _id: "existing" } as never);

    await expect(
      createUser({
        email: "teacher@example.com",
        password: "Password@1",
        fullName: "New Teacher",
        role: "teacher",
      })
    ).rejects.toThrow(ConflictError);
  });

  it("creates a teacher account when the email is free", async () => {
    vi.spyOn(UserModel, "findOne").mockResolvedValueOnce(null);
    vi.spyOn(UserModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      role: "teacher",
      status: "active",
    } as never);

    const user = await createUser({
      email: "teacher@example.com",
      password: "Password@1",
      fullName: "New Teacher",
      role: "teacher",
    });

    expect(user.role).toBe("teacher");
  });

  it("bumps tokenVersion and clears refresh sessions when suspending a user", async () => {
    const userId = new mongoose.Types.ObjectId();
    const doc = {
      _id: userId,
      status: "active",
      tokenVersion: 2,
      activeSessionId: "session-1",
      refreshSessions: [
        { tokenHash: "abc", createdAt: new Date(), expiresAt: new Date(Date.now() + 1000) },
      ],
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(UserModel, "findById").mockResolvedValueOnce(doc as never);

    await updateUserStatus(userId.toString(), "suspended");

    expect(doc.status).toBe("suspended");
    expect(doc.tokenVersion).toBe(3);
    expect(doc.refreshSessions).toEqual([]);
    expect(doc.activeSessionId).toBeUndefined();
  });

  it("throws NotFoundError when updating a missing user", async () => {
    vi.spyOn(UserModel, "findById").mockResolvedValueOnce(null as never);

    await expect(updateUserStatus("missing", "active")).rejects.toThrow(NotFoundError);
  });

  it("revokes every session and bumps tokenVersion when admin logs the user out", async () => {
    const userId = new mongoose.Types.ObjectId();
    const doc = {
      _id: userId,
      status: "active",
      tokenVersion: 4,
      activeSessionId: "session-1",
      refreshSessions: [
        { tokenHash: "abc", createdAt: new Date(), expiresAt: new Date(Date.now() + 1000) },
      ],
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(UserModel, "findById").mockResolvedValueOnce(doc as never);

    await revokeSessions(userId.toString());

    expect(doc.refreshSessions).toEqual([]);
    expect(doc.activeSessionId).toBeUndefined();
    expect(doc.tokenVersion).toBe(5);
    expect(doc.save).toHaveBeenCalled();
  });

  it("throws NotFoundError when revoking sessions of a missing user", async () => {
    vi.spyOn(UserModel, "findById").mockResolvedValueOnce(null as never);

    await expect(revokeSessions("missing")).rejects.toThrow(NotFoundError);
  });
});

describe("listRegisteredStudents", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("only lists student accounts and attaches their current classes", async () => {
    const studentA = new mongoose.Types.ObjectId();
    const studentB = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    let capturedQuery: Record<string, unknown> | undefined;

    const userFind = {
      select: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([
        { _id: studentA, email: "a@example.com", fullName: "An", role: "student" },
        { _id: studentB, email: "b@example.com", fullName: "Binh", role: "student" },
      ]),
    };
    vi.spyOn(UserModel, "find").mockImplementationOnce((query) => {
      capturedQuery = query as Record<string, unknown>;
      return userFind as never;
    });
    vi.spyOn(UserModel, "countDocuments").mockResolvedValueOnce(2 as never);

    const classFind = {
      select: vi.fn().mockReturnThis(),
      sort: vi.fn().mockResolvedValue([
        {
          _id: classId,
          name: "IELTS 6.5",
          code: "ABC123",
          students: [studentA],
        },
      ]),
    };
    vi.spyOn(ClassModel, "find").mockReturnValueOnce(classFind as never);
    vi.spyOn(StudentWarningModel, "aggregate").mockResolvedValueOnce([
      { _id: studentA, count: 2 },
    ] as never);

    const result = await listRegisteredStudents({
      page: 1,
      limit: 20,
      unassigned: false,
    });

    expect(capturedQuery?.role).toBe("student");
    expect(userFind.select).toHaveBeenCalledWith(
      "-passwordHash -refreshSessions -activeSessionId"
    );
    expect(result.students).toHaveLength(2);
    expect(result.students[0].classes).toEqual([
      { id: classId.toString(), name: "IELTS 6.5", code: "ABC123" },
    ]);
    expect(result.students[0].warningCount).toBe(2);
    expect(result.students[1].classes).toEqual([]);
    expect(result.students[1].warningCount).toBe(0);
  });

  it("scopes students and classes to teacher ownership when actor is teacher (BE-CRIT-04)", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const myClassId = new mongoose.Types.ObjectId();
    const myStudentId = new mongoose.Types.ObjectId();
    const foreignStudentId = new mongoose.Types.ObjectId();
    let capturedQuery: Record<string, unknown> | undefined;
    let capturedClassFilter: Record<string, unknown> | undefined;

    vi.spyOn(ClassModel, "find")
      .mockReturnValueOnce({
        select: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue([
            { _id: myClassId, code: "MINE1", students: [myStudentId] },
          ]),
        }),
      } as never)
      .mockImplementationOnce((filter) => {
        capturedClassFilter = filter as Record<string, unknown>;
        return {
          select: vi.fn().mockReturnValue({
            sort: vi.fn().mockResolvedValue([
              { _id: myClassId, name: "My Class", code: "MINE1", students: [myStudentId] },
            ]),
          }),
        } as never;
      });
    vi.spyOn(AssignmentModel, "distinct")
      .mockResolvedValueOnce([] as never)
      .mockResolvedValueOnce([foreignStudentId] as never);
    vi.spyOn(ClassModel, "distinct")
      .mockResolvedValueOnce([myStudentId, foreignStudentId] as never)
      .mockResolvedValueOnce(["FOREIGN1"] as never);

    vi.spyOn(UserModel, "find").mockImplementationOnce((query) => {
      capturedQuery = query as Record<string, unknown>;
      return {
        select: vi.fn().mockReturnThis(),
        sort: vi.fn().mockReturnThis(),
        skip: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue([
          { _id: myStudentId, email: "mine@example.com", fullName: "Mine", role: "student" },
        ]),
      } as never;
    });
    vi.spyOn(UserModel, "countDocuments").mockResolvedValueOnce(1 as never);
    vi.spyOn(StudentWarningModel, "aggregate").mockResolvedValueOnce([] as never);

    const res = await listRegisteredStudents(
      { page: 1, limit: 20, unassigned: false },
      { id: teacherId.toString(), role: "teacher" }
    );

    expect(res.students).toHaveLength(1);
    expect(JSON.stringify(capturedQuery?.$and)).toContain("FOREIGN1");
    expect(String(capturedClassFilter?.teacherId)).toBe(teacherId.toString());
  });

  it("filters out enrolled students when unassigned is true", async () => {
    const enrolled = new mongoose.Types.ObjectId();
    let capturedQuery: Record<string, unknown> | undefined;

    const userFind = {
      select: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([]),
    };
    vi.spyOn(UserModel, "find").mockImplementationOnce((query) => {
      capturedQuery = query as Record<string, unknown>;
      return userFind as never;
    });
    vi.spyOn(UserModel, "countDocuments").mockResolvedValueOnce(0 as never);
    vi.spyOn(ClassModel, "distinct").mockResolvedValueOnce([enrolled] as never);

    await listRegisteredStudents({ page: 1, limit: 20, unassigned: true });

    expect(capturedQuery?._id).toEqual({ $nin: [enrolled] });
    expect(ClassModel.distinct).toHaveBeenCalledWith("students");
  });

  it("escapes regex metacharacters in the search term", async () => {
    let capturedQuery: Record<string, unknown> | undefined;

    const userFind = {
      select: vi.fn().mockReturnThis(),
      sort: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([]),
    };
    vi.spyOn(UserModel, "find").mockImplementationOnce((query) => {
      capturedQuery = query as Record<string, unknown>;
      return userFind as never;
    });
    vi.spyOn(UserModel, "countDocuments").mockResolvedValueOnce(0 as never);

    await listRegisteredStudents({ search: "[", page: 1, limit: 20, unassigned: false });

    const or = capturedQuery?.$or as Array<{ email: RegExp }>;
    expect(or[0].email.source).toBe("\\[");
  });
});

describe("user lifecycle, tier, deletion, warnings & IDOR (BE-CRIT-04)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("approves a pending student, auto-enrolls pendingClassCode owned by teacher, and clears rejectedReason", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const doc = {
      _id: studentId,
      role: "student",
      status: "pending",
      accountTier: "free",
      pendingClassCode: "FOUND1",
      rejectedReason: "old reason",
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(UserModel, "findById").mockResolvedValueOnce(doc as never);
    vi.spyOn(ClassModel, "findOne").mockResolvedValueOnce({
      _id: classId,
      teacherId,
    } as never);
    vi.spyOn(ClassModel, "exists").mockResolvedValue(null);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValue(null);
    const updateClassSpy = vi
      .spyOn(ClassModel, "updateOne")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);
    const invScopeSpy = vi.spyOn(graderScopeUtil, "invalidateGraderScopeCache");

    const updated = await approveUser(
      studentId.toString(),
      { accountTier: "premium" },
      { id: teacherId.toString(), role: "teacher" }
    );

    expect(updated.status).toBe("active");
    expect(updated.accountTier).toBe("premium");
    expect(doc.pendingClassCode).toBeUndefined();
    expect(doc.rejectedReason).toBeUndefined();
    expect(updateClassSpy).toHaveBeenCalledWith(
      { _id: classId },
      { $addToSet: { students: studentId } }
    );
    expect(invScopeSpy).toHaveBeenCalledWith();
  });

  it("forbids teacher from approving a student whose pendingClassCode belongs to another teacher", async () => {
    const teacherA = new mongoose.Types.ObjectId();
    const teacherB = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();

    vi.spyOn(UserModel, "findById").mockResolvedValueOnce({
      _id: studentId,
      role: "student",
      status: "pending",
      pendingClassCode: "OTHER1",
    } as never);
    vi.spyOn(ClassModel, "findOne").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
      teacherId: teacherB,
    } as never);

    await expect(
      approveUser(
        studentId.toString(),
        { accountTier: "free" },
        { id: teacherA.toString(), role: "teacher" }
      )
    ).rejects.toThrow(ForbiddenError);
  });

  it("forbids teacher from approving/managing another teacher and rejects pending unassigned student cleanly", async () => {
    const teacherActor = { id: new mongoose.Types.ObjectId().toString(), role: "teacher" };
    const otherTeacherId = new mongoose.Types.ObjectId();
    vi.spyOn(UserModel, "findById").mockResolvedValueOnce({
      _id: otherTeacherId,
      role: "teacher",
      status: "pending",
    } as never);

    await expect(
      approveUser(otherTeacherId.toString(), { accountTier: "free" }, teacherActor)
    ).rejects.toThrow(ForbiddenError);

    const studentDoc = {
      _id: new mongoose.Types.ObjectId(),
      role: "student",
      status: "pending",
      tokenVersion: 0,
      refreshSessions: [{ tokenHash: "h" }],
      activeSessionId: "s1",
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(UserModel, "findById").mockResolvedValueOnce(studentDoc as never);
    vi.spyOn(ClassModel, "exists").mockResolvedValue(null);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValue(null);

    await rejectUser(studentDoc._id.toString(), "Sai lớp", teacherActor);
    expect(studentDoc.status).toBe("rejected");
    expect(studentDoc.rejectedReason).toBe("Sai lớp");
    expect(studentDoc.refreshSessions).toEqual([]);
  });

  it("updates student tier when teacher owns class and forbids cross-teacher tier/status updates", async () => {
    const teacherActor = { id: new mongoose.Types.ObjectId().toString(), role: "teacher" };
    const studentId = new mongoose.Types.ObjectId();
    const studentDoc = {
      _id: studentId,
      role: "student",
      accountTier: "free",
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(UserModel, "findById").mockResolvedValueOnce(studentDoc as never);
    vi.spyOn(ClassModel, "exists").mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() });
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null);

    await updateUserTier(studentId.toString(), "premium", teacherActor);
    expect(studentDoc.accountTier).toBe("premium");
    expect((studentDoc as { proExpiresAt?: Date | null }).proExpiresAt).toBeNull();

    // Downgrade to free clears proExpiresAt and proTrialEndsAt and invalidates auth cache
    const invCacheSpy = vi.spyOn(authMiddleware, "invalidateAuthUserCache");
    (studentDoc as { proExpiresAt?: Date | null }).proExpiresAt = new Date("2027-01-01T00:00:00.000Z");
    (studentDoc as { proTrialEndsAt?: Date | null }).proTrialEndsAt = new Date("2027-01-01T00:00:00.000Z");
    vi.spyOn(UserModel, "findById").mockResolvedValueOnce(studentDoc as never);
    vi.spyOn(ClassModel, "exists").mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() });
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null);

    await updateUserTier(studentId.toString(), "free", teacherActor);
    expect(studentDoc.accountTier).toBe("free");
    expect((studentDoc as { proExpiresAt?: Date | null }).proExpiresAt).toBeNull();
    expect((studentDoc as { proTrialEndsAt?: Date | null }).proTrialEndsAt).toBeNull();
    expect(invCacheSpy).toHaveBeenCalledWith(studentId.toString());

    vi.spyOn(UserModel, "findById").mockResolvedValueOnce(studentDoc as never);
    vi.spyOn(ClassModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null);

    await expect(
      updateUserStatus(studentId.toString(), "suspended", teacherActor)
    ).rejects.toThrow(ForbiddenError);
  });

  it("deletes student safely, cleaning class refs and warnings, and blocks self/admin/shared-class deletion", async () => {
    const adminId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const adminActor = { id: adminId.toString(), role: "admin" };

    vi.spyOn(UserModel, "findById").mockResolvedValueOnce({
      _id: adminId,
      role: "admin",
    } as never);
    await expect(deleteUser(adminId.toString(), adminActor)).rejects.toThrow(BadRequestError);

    const anotherAdminId = new mongoose.Types.ObjectId();
    vi.spyOn(UserModel, "findById").mockResolvedValueOnce({
      _id: anotherAdminId,
      role: "admin",
    } as never);
    await expect(deleteUser(anotherAdminId.toString(), adminActor)).rejects.toThrow(
      ForbiddenError
    );

    // Teacher cannot delete student who is also enrolled in another teacher's class
    const teacherActor = { id: new mongoose.Types.ObjectId().toString(), role: "teacher" };
    vi.spyOn(UserModel, "findById").mockResolvedValueOnce({
      _id: studentId,
      role: "student",
    } as never);
    vi.spyOn(ClassModel, "exists")
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() }) // in teacher's class
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() }); // also in other teacher's class
    vi.spyOn(AssignmentModel, "exists").mockResolvedValue(null);
    await expect(deleteUser(studentId.toString(), teacherActor)).rejects.toThrow(ForbiddenError);

    // Teacher cannot delete student who has a direct assignment from another teacher
    vi.spyOn(UserModel, "findById").mockResolvedValueOnce({
      _id: studentId,
      role: "student",
    } as never);
    vi.spyOn(ClassModel, "exists")
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() }) // in teacher's class
      .mockResolvedValueOnce(null); // not in other teacher's class
    vi.spyOn(AssignmentModel, "exists")
      .mockResolvedValueOnce(null) // canStaffViewStudent
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() }); // foreign direct assignment
    await expect(deleteUser(studentId.toString(), teacherActor)).rejects.toThrow(ForbiddenError);

    vi.spyOn(UserModel, "findById").mockResolvedValueOnce({
      _id: studentId,
      role: "student",
    } as never);
    const pullSpy = vi.spyOn(ClassModel, "updateMany").mockResolvedValueOnce({} as never);
    const warnDelSpy = vi
      .spyOn(StudentWarningModel, "deleteMany")
      .mockResolvedValueOnce({} as never);
    const userDelSpy = vi
      .spyOn(UserModel, "findByIdAndDelete")
      .mockResolvedValueOnce({} as never);
    const invScopeSpy = vi.spyOn(graderScopeUtil, "invalidateGraderScopeCache");

    await deleteUser(studentId.toString(), adminActor);

    expect(pullSpy).toHaveBeenCalledWith(
      { students: studentId },
      { $pull: { students: studentId } }
    );
    expect(warnDelSpy).toHaveBeenCalledWith({ studentId });
    expect(userDelSpy).toHaveBeenCalledWith(studentId);
    expect(invScopeSpy).toHaveBeenCalledWith();
  });

  it("issues, lists, deletes and acknowledges student warnings with ownership checks", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const otherTeacherId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const warningId = new mongoose.Types.ObjectId();

    vi.spyOn(UserModel, "findById").mockResolvedValueOnce({
      _id: studentId,
      role: "student",
    } as never);
    vi.spyOn(ClassModel, "exists").mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() });
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null);

    const createdDoc = {
      _id: warningId,
      studentId,
      issuedBy: teacherId,
      reason: "Không làm bài tập về nhà",
      acknowledgedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    vi.spyOn(StudentWarningModel, "create").mockResolvedValueOnce(createdDoc as never);
    vi.spyOn(StudentWarningModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce({
        ...createdDoc,
        issuedBy: { _id: teacherId, fullName: "Cô Lan", role: "teacher" },
      }),
    } as never);

    const issued = await issueStudentWarning(
      studentId.toString(),
      { reason: "Không làm bài tập về nhà" },
      { id: teacherId.toString(), role: "teacher" }
    );

    expect(issued.reason).toBe("Không làm bài tập về nhà");
    expect(issued.issuedByName).toBe("Cô Lan");

    // Cross-teacher cannot issue warning
    vi.spyOn(UserModel, "findById").mockResolvedValueOnce({
      _id: studentId,
      role: "student",
    } as never);
    vi.spyOn(ClassModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null);
    await expect(
      issueStudentWarning(
        studentId.toString(),
        { reason: "Spam" },
        { id: otherTeacherId.toString(), role: "teacher" }
      )
    ).rejects.toThrow(ForbiddenError);

    // Cross-teacher cannot list warnings
    vi.spyOn(UserModel, "exists").mockResolvedValueOnce({ _id: studentId });
    vi.spyOn(ClassModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null);
    await expect(
      listStudentWarnings(studentId.toString(), {
        id: otherTeacherId.toString(),
        role: "teacher",
      })
    ).rejects.toThrow(ForbiddenError);

    // Deleting warning validates warning.studentId === studentId
    const otherStudentId = new mongoose.Types.ObjectId();
    vi.spyOn(StudentWarningModel, "findById").mockResolvedValueOnce(createdDoc as never);
    await expect(
      deleteStudentWarning(otherStudentId.toString(), warningId.toString(), {
        id: teacherId.toString(),
        role: "teacher",
      })
    ).rejects.toThrow(NotFoundError);

    const ackDoc = {
      ...createdDoc,
      acknowledgedAt: null as Date | null,
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(StudentWarningModel, "findById")
      .mockResolvedValueOnce(ackDoc as never)
      .mockReturnValueOnce({
        populate: vi.fn().mockResolvedValueOnce({
          ...ackDoc,
          acknowledgedAt: new Date(),
          issuedBy: { _id: teacherId, fullName: "Cô Lan", role: "teacher" },
        }),
      } as never);

    const acked = await acknowledgeWarning(warningId.toString(), studentId.toString());
    expect(acked.acknowledgedAt).not.toBeNull();
    expect(ackDoc.save).toHaveBeenCalled();
  });
});

describe("teacherProfile management & grader listRegisteredStudents", () => {
  afterEach(() => {
    graderScopeUtil.invalidateGraderScopeCache();
    vi.restoreAllMocks();
  });

  it("getTeacherProfile resolves assignedClasses and assignedStudents for a teacher and rejects non-teachers", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: teacherId,
          role: "student",
        }),
      }),
    } as never);
    await expect(getTeacherProfile(teacherId.toString())).rejects.toThrow(BadRequestError);

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: teacherId,
          role: "teacher",
          fullName: "Cô Mai",
          email: "mai@example.com",
          teacherProfile: {
            mode: "grader",
            assignedClassIds: [classId],
            assignedStudentIds: [studentId],
            canGradeWriting: true,
            canGradeSpeaking: false,
          },
        }),
      }),
    } as never);
    vi.spyOn(ClassModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        populate: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue([
            {
              _id: classId,
              name: "IELTS 7.0",
              code: "I70",
              teacherId: { fullName: "Thầy Hùng" },
            },
          ]),
        }),
      }),
    } as never);
    vi.spyOn(UserModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue([
          { _id: studentId, fullName: "An", email: "an@example.com" },
        ]),
      }),
    } as never);

    const profile = await getTeacherProfile(teacherId.toString());
    expect(profile.mode).toBe("grader");
    expect(profile.assignedClasses).toEqual([
      { id: classId.toString(), name: "IELTS 7.0", code: "I70", teacherName: "Thầy Hùng" },
    ]);
    expect(profile.assignedStudents).toEqual([
      { id: studentId.toString(), fullName: "An", email: "an@example.com" },
    ]);
    expect(profile.canGradeWriting).toBe(true);
    expect(profile.canGradeSpeaking).toBe(false);
  });

  it("updateTeacherProfile validates role, class/student existence, persists, and invalidates auth + grader caches", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const adminId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();

    const doc = {
      _id: teacherId,
      role: "teacher",
      teacherProfile: undefined as unknown,
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(UserModel, "findById").mockResolvedValueOnce(doc as never);
    vi.spyOn(ClassModel, "countDocuments").mockResolvedValueOnce(0 as never);

    await expect(
      updateTeacherProfile(
        teacherId.toString(),
        { mode: "grader", assignedClassIds: [classId.toString()] },
        adminId.toString()
      )
    ).rejects.toThrow(BadRequestError);

    vi.spyOn(UserModel, "findById").mockResolvedValueOnce(doc as never);
    vi.spyOn(ClassModel, "countDocuments").mockResolvedValueOnce(1 as never);
    vi.spyOn(UserModel, "countDocuments").mockResolvedValueOnce(1 as never);
    const invAuthSpy = vi.spyOn(authMiddleware, "invalidateAuthUserCache");
    const invScopeSpy = vi.spyOn(graderScopeUtil, "invalidateGraderScopeCache");

    const updated = await updateTeacherProfile(
      teacherId.toString(),
      {
        mode: "grader",
        assignedClassIds: [classId.toString()],
        assignedStudentIds: [studentId.toString()],
        canGradeWriting: true,
        canGradeSpeaking: false,
      },
      adminId.toString()
    );

    expect(doc.save).toHaveBeenCalledTimes(1);
    expect(invAuthSpy).toHaveBeenCalledWith(teacherId.toString());
    expect(invScopeSpy).toHaveBeenCalledWith(teacherId.toString());
    expect(updated.teacherProfile?.mode).toBe("grader");
    expect(updated.teacherProfile?.canGradeSpeaking).toBe(false);
  });

  it("listRegisteredStudents returns empty for grader when unassigned, pending, or forClassPicker, and scopes normal list to grader studentIds", async () => {
    const graderId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const s1 = new mongoose.Types.ObjectId();

    const emptyUnassigned = await listRegisteredStudents(
      { page: 1, limit: 20, unassigned: true },
      { id: graderId.toString(), role: "teacher", teacherMode: "grader" }
    );
    expect(emptyUnassigned.students).toEqual([]);
    expect(emptyUnassigned.total).toBe(0);

    const emptyPending = await listRegisteredStudents(
      { page: 1, limit: 20, unassigned: false, status: "pending" },
      { id: graderId.toString(), role: "teacher", teacherMode: "grader" }
    );
    expect(emptyPending.students).toEqual([]);

    const emptyPicker = await listRegisteredStudents(
      { page: 1, limit: 20, unassigned: false, forClassPicker: true },
      { id: graderId.toString(), role: "teacher", teacherMode: "grader" }
    );
    expect(emptyPicker.students).toEqual([]);

    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValueOnce({
      mode: "grader",
      studentIds: [s1],
      classIds: [classId],
      canGradeWriting: true,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    });

    let capturedQuery: Record<string, unknown> | undefined;
    vi.spyOn(UserModel, "find").mockImplementationOnce((q) => {
      capturedQuery = q as Record<string, unknown>;
      return {
        select: vi.fn().mockReturnThis(),
        sort: vi.fn().mockReturnThis(),
        skip: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue([
          { _id: s1, email: "s1@example.com", fullName: "S1", role: "student" },
        ]),
      } as never;
    });
    vi.spyOn(UserModel, "countDocuments").mockResolvedValueOnce(1 as never);
    let capturedClassFilter: Record<string, unknown> | undefined;
    vi.spyOn(ClassModel, "find").mockImplementationOnce((filter) => {
      capturedClassFilter = filter as Record<string, unknown>;
      return {
        select: vi.fn().mockReturnValue({
          sort: vi.fn().mockResolvedValue([
            { _id: classId, name: "Class A", code: "CA", students: [s1] },
          ]),
        }),
      } as never;
    });
    vi.spyOn(StudentWarningModel, "aggregate").mockResolvedValueOnce([] as never);

    const scoped = await listRegisteredStudents(
      { page: 1, limit: 20, unassigned: false },
      { id: graderId.toString(), role: "teacher", teacherMode: "grader" }
    );
    expect(scoped.students).toHaveLength(1);
    expect(JSON.stringify(capturedQuery)).toContain(s1.toString());
    expect(capturedClassFilter?._id).toEqual({ $in: [classId] });
  });

  it("updateUserTier('free') cancels active SubscriptionModel with endAt: now and appends history", async () => {
    const adminActor = { id: new mongoose.Types.ObjectId().toString(), role: "admin" };
    const studentId = new mongoose.Types.ObjectId();
    const studentDoc = {
      _id: studentId,
      role: "student",
      accountTier: "premium",
      proExpiresAt: new Date(Date.now() + 86_400_000),
      proTrialEndsAt: new Date(Date.now() + 86_400_000),
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(UserModel, "findById").mockResolvedValueOnce(studentDoc as never);
    const subUpdateSpy = vi
      .spyOn(SubscriptionModel, "updateMany")
      .mockResolvedValueOnce({ modifiedCount: 1 } as never);

    await updateUserTier(studentId.toString(), "free", adminActor);

    expect(studentDoc.accountTier).toBe("free");
    expect(studentDoc.proExpiresAt).toBeNull();
    expect(studentDoc.proTrialEndsAt).toBeNull();
    expect(subUpdateSpy).toHaveBeenCalledWith(
      { userId: studentId, status: "active" },
      expect.objectContaining({
        $set: expect.objectContaining({
          status: "cancelled",
          endAt: expect.any(Date),
        }),
        $push: expect.objectContaining({
          history: expect.objectContaining({
            action: "cancelled",
          }),
        }),
      })
    );
  });
});
