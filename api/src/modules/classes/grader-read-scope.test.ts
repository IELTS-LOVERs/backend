import type { Request, Response } from "express";
import mongoose from "mongoose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "../../common/errors/AppError.js";
import * as graderScopeUtil from "../../common/utils/grader-scope.util.js";
import { getClassAnalytics, getStudentProgress } from "../analytics/analytics.service.js";
import * as classIntelligence from "../analytics/class-intelligence.js";
import * as studentIntelligence from "../analytics/student-intelligence.js";
import { getAttemptEvents } from "../anti-cheat/anti-cheat.service.js";
import { ExamEventModel } from "../anti-cheat/exam-event.model.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { getAttemptResult, getAttemptReview, listSubmissions } from "../attempts/attempt-reporting.service.js";
import { ExamModel } from "../exams/exam.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { getHeatmap as getPracticeHeatmapController } from "../practice/practice.controller.js";
import { listStudents as listStudentsController } from "../users/user.controller.js";
import { UserModel } from "../users/user.model.js";
import * as userService from "../users/user.service.js";
import { ClassModel } from "./class.model.js";
import {
  addStudentByEmail,
  batchAddStudents,
  deleteClass,
  getClassDetail,
  getClassesByUser,
  joinClass,
  leaveClass,
  removeStudent,
  updateClass,
} from "./class.service.js";

describe("Grader Read Scopes, PII Stripping, Cache Invalidation & criteriaComments (P1-M2)", () => {
  const graderId = new mongoose.Types.ObjectId();
  const ownerTeacherId = new mongoose.Types.ObjectId();
  const classAId = new mongoose.Types.ObjectId();
  const classBId = new mongoose.Types.ObjectId();
  const studentInScopeId = new mongoose.Types.ObjectId();
  const studentOutScopeId = new mongoose.Types.ObjectId();

  beforeEach(() => {
    graderScopeUtil.invalidateGraderScopeCache();
  });

  afterEach(() => {
    graderScopeUtil.invalidateGraderScopeCache();
    vi.restoreAllMocks();
  });

  function mockGraderScope(
    classIds = [classAId],
    studentIds = [studentInScopeId]
  ) {
    return vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValue({
      mode: "grader",
      classIds,
      studentIds,
      canGradeWriting: true,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    });
  }

  describe("class.service.ts grader read scope & PII stripping", () => {
    it("getClassesByUser queries { _id: { $in: scope.classIds } } for grader", async () => {
      mockGraderScope([classAId], [studentInScopeId]);
      const findSpy = vi.spyOn(ClassModel, "find").mockReturnValueOnce({
        sort: vi.fn().mockResolvedValueOnce([
          {
            _id: classAId,
            name: "Class A",
            code: "CLSA01",
            students: [studentInScopeId],
            teacherId: ownerTeacherId,
          },
        ]),
      } as never);
      vi.spyOn(AssignmentModel, "aggregate").mockResolvedValueOnce([] as never);

      const classes = await getClassesByUser(graderId.toString(), "teacher", "grader");

      expect(findSpy).toHaveBeenCalledWith({ _id: { $in: [classAId] } });
      expect(classes).toHaveLength(1);
      expect(classes[0].id).toBe(classAId.toString());
    });

    it("getClassDetail allows in-scope class for grader and strips phone, parentPhone, tuitionFee, academicNotes", async () => {
      mockGraderScope([classAId], [studentInScopeId]);
      const mockCls = {
        _id: classAId,
        name: "Class A",
        code: "CLSA01",
        teacherId: { _id: ownerTeacherId, fullName: "Owner Teacher" },
        students: [
          {
            _id: studentInScopeId,
            email: "student@example.com",
            fullName: "Nguyen Van A",
            targetBand: 7.0,
            phone: "0901234567",
            parentPhone: "0907654321",
            classLevelLabel: "IELTS 6.5",
            tuitionFee: "10,000,000 VND",
            academicNotes: "Private financial/academic note",
            examDate: new Date("2026-12-20T00:00:00Z"),
            milestoneTests: [],
          },
        ],
      };

      const populateMock = vi.fn();
      populateMock
        .mockReturnValueOnce({ populate: populateMock })
        .mockResolvedValueOnce(mockCls);
      vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
        populate: populateMock,
      } as never);

      const detail = await getClassDetail(
        classAId.toString(),
        graderId.toString(),
        "teacher",
        "grader"
      );

      expect(detail.id).toBe(classAId.toString());
      expect(detail.students).toHaveLength(1);
      const student = detail.students[0];
      expect(student.fullName).toBe("Nguyen Van A");
      expect(student.email).toBe("student@example.com");
      expect(student).not.toHaveProperty("phone");
      expect(student).not.toHaveProperty("parentPhone");
      expect(student).not.toHaveProperty("tuitionFee");
      expect(student).not.toHaveProperty("academicNotes");
    });

    it("getClassDetail rejects out-of-scope class for grader with 403 FORBIDDEN", async () => {
      mockGraderScope([classAId], [studentInScopeId]);
      const mockCls = {
        _id: classBId,
        name: "Class B",
        code: "CLSB02",
        teacherId: { _id: ownerTeacherId, fullName: "Owner Teacher" },
        students: [],
      };
      const populateMock = vi.fn();
      populateMock
        .mockReturnValueOnce({ populate: populateMock })
        .mockResolvedValueOnce(mockCls);
      vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
        populate: populateMock,
      } as never);

      await expect(
        getClassDetail(classBId.toString(), graderId.toString(), "teacher", "grader")
      ).rejects.toThrow(ForbiddenError);
    });
  });

  describe("class.service.ts invalidates grader scope cache on roster/class mutations", () => {
    it("calls invalidateGraderScopeCache on addStudentByEmail, batchAddStudents, removeStudent, joinClass, leaveClass, deleteClass, updateClass", async () => {
      const invSpy = vi.spyOn(graderScopeUtil, "invalidateGraderScopeCache");

      // 1. addStudentByEmail
      vi.spyOn(ClassModel, "findById").mockResolvedValueOnce({
        _id: classAId,
        teacherId: ownerTeacherId,
      } as never);
      vi.spyOn(UserModel, "findOne").mockResolvedValueOnce({
        _id: studentInScopeId,
        email: "s@example.com",
        fullName: "S",
      } as never);
      vi.spyOn(ClassModel, "updateOne").mockResolvedValueOnce({ matchedCount: 1 } as never);
      await addStudentByEmail(
        classAId.toString(),
        ownerTeacherId.toString(),
        "teacher",
        "s@example.com"
      );
      expect(invSpy).toHaveBeenCalledTimes(1);

      // 2. batchAddStudents
      vi.spyOn(ClassModel, "findById").mockResolvedValueOnce({
        _id: classAId,
        teacherId: ownerTeacherId,
        students: [],
      } as never);
      vi.spyOn(UserModel, "find").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce([
            { _id: studentInScopeId, email: "s@example.com", fullName: "S" },
          ]),
        }),
      } as never);
      vi.spyOn(ClassModel, "updateOne").mockResolvedValueOnce({ matchedCount: 1 } as never);
      await batchAddStudents(classAId.toString(), ownerTeacherId.toString(), "teacher", {
        studentIds: [studentInScopeId.toString()],
      });
      expect(invSpy).toHaveBeenCalledTimes(2);

      // 3. removeStudent
      vi.spyOn(ClassModel, "findById").mockResolvedValueOnce({
        _id: classAId,
        teacherId: ownerTeacherId,
      } as never);
      vi.spyOn(ClassModel, "updateOne").mockResolvedValueOnce({ matchedCount: 1 } as never);
      await removeStudent(
        classAId.toString(),
        ownerTeacherId.toString(),
        "teacher",
        studentInScopeId.toString()
      );
      expect(invSpy).toHaveBeenCalledTimes(3);

      // 4. joinClass
      vi.spyOn(ClassModel, "findOne").mockResolvedValueOnce({
        _id: classAId,
        name: "A",
      } as never);
      vi.spyOn(ClassModel, "updateOne").mockResolvedValueOnce({ matchedCount: 1 } as never);
      await joinClass(studentInScopeId.toString(), "CLSA01");
      expect(invSpy).toHaveBeenCalledTimes(4);

      // 5. leaveClass
      vi.spyOn(ClassModel, "findById").mockResolvedValueOnce({
        _id: classAId,
      } as never);
      vi.spyOn(ClassModel, "updateOne").mockResolvedValueOnce({ matchedCount: 1 } as never);
      await leaveClass(classAId.toString(), studentInScopeId.toString());
      expect(invSpy).toHaveBeenCalledTimes(5);

      // 6. deleteClass
      vi.spyOn(ClassModel, "findById").mockResolvedValueOnce({
        _id: classAId,
        teacherId: ownerTeacherId,
        students: [],
      } as never);
      vi.spyOn(AssignmentModel, "countDocuments").mockResolvedValueOnce(0 as never);
      vi.spyOn(ClassModel, "deleteOne").mockResolvedValueOnce({ deletedCount: 1 } as never);
      await deleteClass(classAId.toString(), ownerTeacherId.toString(), "teacher");
      expect(invSpy).toHaveBeenCalledTimes(6);

      // 7. updateClass
      vi.spyOn(ClassModel, "findById").mockResolvedValueOnce({
        _id: classAId,
        name: "A",
        code: "CLSA01",
        teacherId: ownerTeacherId,
        students: [],
        save: vi.fn().mockResolvedValueOnce(undefined),
      } as never);
      await updateClass(classAId.toString(), ownerTeacherId.toString(), "teacher", {
        status: "archived",
      });
      expect(invSpy).toHaveBeenCalledTimes(7);
    });
  });

  describe("attempt-reporting.service.ts & anti-cheat.service.ts grader scope + criteriaComments", () => {
    it("listSubmissions rejects out-of-scope classId for grader and allows in-scope classId owned by another teacher", async () => {
      mockGraderScope([classAId], [studentInScopeId]);

      vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({
            _id: classBId,
            teacherId: ownerTeacherId,
            students: [studentOutScopeId],
          }),
        }),
      } as never);

      await expect(
        listSubmissions(
          { id: graderId.toString(), role: "teacher", teacherMode: "grader" },
          { classId: classBId.toString(), page: 1, limit: 20 }
        )
      ).rejects.toThrow(ForbiddenError);

      vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({
            _id: classAId,
            teacherId: ownerTeacherId,
            students: [studentInScopeId],
          }),
        }),
      } as never);
      const countSpy = vi.spyOn(AttemptModel, "countDocuments").mockResolvedValueOnce(0 as never);
      vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
        select: vi.fn().mockReturnThis(),
        populate: vi.fn().mockReturnThis(),
        sort: vi.fn().mockReturnThis(),
        skip: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        lean: vi.fn().mockResolvedValueOnce([]),
      } as never);

      const result = await listSubmissions(
        { id: graderId.toString(), role: "teacher", teacherMode: "grader" },
        { classId: classAId.toString(), page: 1, limit: 20 }
      );
      expect(result.items).toEqual([]);
      expect(countSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          $and: expect.arrayContaining([
            { $or: [{ studentId: { $in: [studentInScopeId] } }] },
            { studentId: { $in: [studentInScopeId] } },
          ]),
        })
      );
    });

    it("getAttemptResult allows grader in-scope, returns criteriaComments when showScore=true, and masks writingReview when showScore=false", async () => {
      mockGraderScope([classAId], [studentInScopeId]);
      const attemptId = new mongoose.Types.ObjectId();
      const examId = new mongoose.Types.ObjectId();

      const mockAttempt = {
        _id: attemptId,
        studentId: {
          _id: studentInScopeId,
          fullName: "Student A",
          email: "student@example.com",
        },
        examId,
        assignmentId: null,
        status: "submitted",
        examKind: "practice",
        scoringMode: "raw",
        startedAt: new Date("2026-12-01T10:00:00Z"),
        submittedAt: new Date("2026-12-01T10:30:00Z"),
        answers: [],
        resultDetails: [
          {
            questionId: new mongoose.Types.ObjectId(),
            questionNumber: 1,
            groupType: "writing_task1",
            skill: "writing",
            studentAnswer: "Essay",
            acceptedAnswers: [],
            isCorrect: false,
            points: 0,
            prompt: "Task 1",
          },
        ],
        scores: { writingBand: 6.5 },
      };

      vi.spyOn(AttemptModel, "countDocuments").mockResolvedValue(0 as never);
      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValueOnce(mockAttempt),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({
            _id: examId,
            title: "Writing Practice",
            createdBy: ownerTeacherId,
            kind: "practice",
            status: "published",
            sections: [],
          }),
        }),
      } as never);
      vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        attemptId,
        teacherId: graderId,
        task1: {
          score: 6.5,
          comment: "Good overview",
          criteria: { ta: 6.5, cc: 6.5, lr: 6.5, gra: 6.5 },
          criteriaComments: {
            ta: "Clear overview",
            cc: "Good linking",
            lr: "Varied vocab",
            gra: "Minor slips",
          },
        },
        task2: {
          score: 7.0,
          comment: "Strong argument",
          criteria: { tr: 7.0, cc: 7.0, lr: 7.0, gra: 7.0 },
          criteriaComments: {
            tr: "Fully addressed",
            cc: "Logical flow",
            lr: "Academic lexis",
            gra: "Complex clauses",
          },
        },
        overallWritingScore: 7.0,
        generalFeedback: "Well done",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never);

      const res = await getAttemptResult(attemptId.toString(), {
        id: graderId.toString(),
        role: "teacher",
        teacherMode: "grader",
      });

      expect(res.writingReview?.task1?.criteriaComments).toEqual({
        ta: "Clear overview",
        cc: "Good linking",
        lr: "Varied vocab",
        gra: "Minor slips",
      });
      expect(res.writingReview?.task2?.criteriaComments).toEqual({
        tr: "Fully addressed",
        cc: "Logical flow",
        lr: "Academic lexis",
        gra: "Complex clauses",
      });

      // Now verify !showScore masks writingReview (and criteriaComments) for student
      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValueOnce({
          ...mockAttempt,
          examKind: "mock",
          scoringMode: "band",
          assignmentId: {
            _id: new mongoose.Types.ObjectId(),
            teacherId: ownerTeacherId,
            showScoreAfterSubmit: false,
            status: "active",
          },
        }),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({
            _id: examId,
            title: "Mock Hidden",
            createdBy: ownerTeacherId,
            kind: "mock",
            status: "published",
            sections: [],
          }),
        }),
      } as never);
      vi.spyOn(WritingReviewModel, "findOne").mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        attemptId,
        teacherId: graderId,
        task1: {
          score: 6.5,
          criteriaComments: { ta: "Secret" },
        },
        overallWritingScore: 6.5,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as never);

      const hiddenRes = await getAttemptResult(attemptId.toString(), {
        id: studentInScopeId.toString(),
        role: "student",
      });
      expect(hiddenRes.showScore).toBe(false);
      expect(hiddenRes.writingReview).toBeNull();
    });

    it("getAttemptReview allows grader in-scope", async () => {
      mockGraderScope([classAId], [studentInScopeId]);
      const attemptId = new mongoose.Types.ObjectId();
      const examId = new mongoose.Types.ObjectId();

      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValueOnce({
          _id: attemptId,
          studentId: studentInScopeId,
          examId,
          assignmentId: null,
          status: "submitted",
          answers: [],
          questionOrder: [],
        }),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
        populate: vi.fn().mockResolvedValueOnce({
          _id: examId,
          title: "Exam",
          createdBy: ownerTeacherId,
          kind: "practice",
          sections: [],
        }),
      } as never);

      const review = await getAttemptReview(attemptId.toString(), {
        id: graderId.toString(),
        role: "teacher",
        teacherMode: "grader",
      });
      expect(review.attemptId).toBe(attemptId.toString());
    });

    it("getAttemptEvents propagates teacherMode so grader can inspect in-scope attempt events", async () => {
      mockGraderScope([classAId], [studentInScopeId]);
      const attemptId = new mongoose.Types.ObjectId();

      const populateMock = vi.fn();
      populateMock
        .mockReturnValueOnce({ populate: populateMock })
        .mockResolvedValueOnce({
          _id: attemptId,
          studentId: studentInScopeId,
          examId: { _id: new mongoose.Types.ObjectId(), createdBy: ownerTeacherId },
          assignmentId: null,
          suspicious: false,
        });
      vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
        populate: populateMock,
      } as never);
      vi.spyOn(ExamEventModel, "find").mockReturnValueOnce({
        sort: vi.fn().mockResolvedValueOnce([]),
      } as never);

      const eventsRes = await getAttemptEvents(attemptId.toString(), {
        id: graderId.toString(),
        role: "teacher",
        teacherMode: "grader",
      });
      expect(eventsRes.attemptId).toBe(attemptId.toString());
      expect(eventsRes.events).toEqual([]);
    });
  });

  describe("analytics.service.ts grader scope", () => {
    it("getClassAnalytics allows grader for classId in scope.classIds and rejects out-of-scope class", async () => {
      mockGraderScope([classAId], [studentInScopeId]);
      vi.spyOn(classIntelligence, "getClassIntelligence").mockResolvedValue({
        assignmentSeries: [],
        weeklySeries: [],
        groupTypeBottlenecks: [],
        studentQuadrants: [],
        targetBand: null,
        bandHistogram: [],
        writingCriteriaAverage: null,
        speakingAverage: null,
      });

      vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({
            _id: classBId,
            name: "Class B",
            code: "CLSB02",
            teacherId: ownerTeacherId,
            students: [],
          }),
        }),
      } as never);

      await expect(
        getClassAnalytics(
          classBId.toString(),
          graderId.toString(),
          "teacher",
          "all",
          "grader"
        )
      ).rejects.toThrow(ForbiddenError);

      vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({
            _id: classAId,
            name: "Class A",
            code: "CLSA01",
            teacherId: ownerTeacherId,
            students: [],
          }),
        }),
      } as never);

      const res = await getClassAnalytics(
        classAId.toString(),
        graderId.toString(),
        "teacher",
        "all",
        "grader"
      );
      expect(res.class.id).toBe(classAId.toString());
    });

    it("getStudentProgress respects grader scope via canStaffViewStudent(teacherMode)", async () => {
      mockGraderScope([classAId], [studentInScopeId]);
      vi.spyOn(studentIntelligence, "getStudentIntelligence").mockResolvedValue({
        targetBand: null,
        deltaFromTarget: null,
      } as never);

      await expect(
        getStudentProgress(
          { id: graderId.toString(), role: "teacher", teacherMode: "grader" },
          { studentId: studentOutScopeId.toString() }
        )
      ).rejects.toThrow(ForbiddenError);

      vi.spyOn(UserModel, "findById").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({
            _id: studentInScopeId,
            role: "student",
            fullName: "Student A",
            email: "s@example.com",
          }),
        }),
      } as never);
      vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
        select: vi.fn().mockReturnThis(),
        populate: vi.fn().mockReturnThis(),
        sort: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        lean: vi.fn().mockResolvedValueOnce([]),
      } as never);

      const progress = await getStudentProgress(
        { id: graderId.toString(), role: "teacher", teacherMode: "grader" },
        { studentId: studentInScopeId.toString() }
      );
      expect(progress.studentId).toBe(studentInScopeId.toString());
    });

    it("getStudentProgress strips phone, parentPhone, tuitionFee, and academicNotes for grader", async () => {
      mockGraderScope([classAId], [studentInScopeId]);
      vi.spyOn(studentIntelligence, "getStudentIntelligence").mockResolvedValue({
        targetBand: null,
        deltaFromTarget: null,
      } as never);
      vi.spyOn(UserModel, "findById").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({
            _id: studentInScopeId,
            role: "student",
            fullName: "Student A",
            email: "s@example.com",
            phone: "0901234567",
            parentPhone: "0907654321",
            tuitionFee: "10,000,000 VND",
            academicNotes: "Private academic note",
          }),
        }),
      } as never);
      vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
        select: vi.fn().mockReturnThis(),
        populate: vi.fn().mockReturnThis(),
        sort: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        lean: vi.fn().mockResolvedValueOnce([]),
      } as never);

      const progress = await getStudentProgress(
        { id: graderId.toString(), role: "teacher", teacherMode: "grader" },
        { studentId: studentInScopeId.toString() }
      );
      expect(progress.studentTracking?.phone).toBeNull();
      expect(progress.studentTracking?.parentPhone).toBeNull();
      expect(progress.studentTracking?.tuitionFee).toBeNull();
      expect(progress.studentTracking?.academicNotes).toBeNull();
    });
  });

  describe("practice heatmap & students list grader parity + PII stripping", () => {
    it("GET /api/practice/heatmap controller propagates teacherMode so grader can view in-scope student heatmap", async () => {
      mockGraderScope([classAId], [studentInScopeId]);
      vi.spyOn(ClassModel, "exists").mockResolvedValue(null as never);
      vi.spyOn(AssignmentModel, "exists").mockResolvedValue(null as never);
      vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          populate: vi.fn().mockReturnValueOnce({
            lean: vi.fn().mockResolvedValueOnce([]),
          }),
        }),
      } as never);

      const jsonMock = vi.fn();
      const statusMock = vi.fn().mockReturnValue({ json: jsonMock });
      const req = {
        user: {
          id: graderId.toString(),
          role: "teacher",
          email: "grader@example.com",
          accountTier: "free",
          teacherMode: "grader",
        },
        query: { studentId: studentInScopeId.toString() },
      } as unknown as Request;
      const res = { status: statusMock, json: jsonMock } as unknown as Response;

      await expect(getPracticeHeatmapController(req, res)).resolves.toBeUndefined();
      expect(statusMock).toHaveBeenCalledWith(200);
    });

    it("listStudents controller strips phone, parentPhone, tuitionFee, and academicNotes for grader", async () => {
      vi.spyOn(userService, "listRegisteredStudents").mockResolvedValueOnce({
        students: [
          {
            user: {
              _id: studentInScopeId,
              email: "s@example.com",
              fullName: "Student A",
              role: "student",
              status: "active",
              accountTier: "free",
              phone: "0901234567",
              parentPhone: "0907654321",
              tuitionFee: "12,000,000 VND",
              academicNotes: "Private note",
              milestoneTests: [],
              createdAt: new Date(),
              updatedAt: new Date(),
            } as never,
            classes: [{ id: classAId.toString(), name: "Class A", code: "CLSA01" }],
            warningCount: 0,
          },
        ],
        page: 1,
        limit: 20,
        total: 1,
        totalPages: 1,
        upcomingExamCount: 0,
      });

      let payload: { data?: Array<Record<string, unknown>> } | undefined;
      const jsonMock = vi.fn((body: { data?: Array<Record<string, unknown>> }) => {
        payload = body;
      });
      const statusMock = vi.fn().mockReturnValue({ json: jsonMock });
      const req = {
        user: {
          id: graderId.toString(),
          role: "teacher",
          email: "grader@example.com",
          accountTier: "free",
          teacherMode: "grader",
        },
        query: { page: 1, limit: 20 },
      } as unknown as Request;
      const res = { status: statusMock, json: jsonMock } as unknown as Response;

      await listStudentsController(req, res);

      const first = payload?.data?.[0];
      expect(first).toBeDefined();
      expect(first?.phone).toBeNull();
      expect(first?.parentPhone).toBeNull();
      expect(first?.tuitionFee).toBeNull();
      expect(first?.academicNotes).toBeNull();
    });
  });
});
