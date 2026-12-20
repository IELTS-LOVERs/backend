import mongoose from "mongoose";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BadRequestError, ForbiddenError } from "../../common/errors/AppError.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { ClassModel } from "../classes/class.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { UserModel } from "../users/user.model.js";
import * as classIntelligence from "./class-intelligence.js";
import * as studentIntelligence from "./student-intelligence.js";
import {
  getClassAnalytics,
  getExamAnalytics,
  getStudentProgress,
} from "./analytics.service.js";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(AttemptModel, "distinct").mockResolvedValue([] as never);
  vi.spyOn(classIntelligence, "getClassIntelligence").mockResolvedValue({
    assignmentSeries: [], weeklySeries: [], groupTypeBottlenecks: [], studentQuadrants: [],
    targetBand: null, bandHistogram: [], writingCriteriaAverage: null, speakingAverage: null,
  });
  vi.spyOn(studentIntelligence, "getStudentIntelligence").mockImplementation(async (_id, _hidden, targetBand) => ({
    targetBand, deltaFromTarget: null,
  }) as never);
});

describe("getExamAnalytics", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();
  const q1 = new mongoose.Types.ObjectId();
  const q2 = new mongoose.Types.ObjectId();

  function mockExam(createdBy: mongoose.Types.ObjectId = teacherId) {
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          _id: examId,
          title: "Mock",
          status: "published",
          createdBy,
          sections: [
            {
              skill: "listening",
              part: 1,
              title: "S1",
              questionGroups: [
                {
                  groupType: "form_completion",
                  config: {},
                  questions: [
                    {
                      _id: q1,
                      questionNumber: 1,
                      prompt: "Q1",
                      acceptedAnswers: ["London"],
                      points: 1,
                    },
                    {
                      _id: q2,
                      questionNumber: 2,
                      prompt: "Q2",
                      acceptedAnswers: ["Paris"],
                      points: 1,
                    },
                  ],
                },
              ],
            },
          ],
        }),
      }),
    } as never);
  }

  it("throws ForbiddenError for a non-owner teacher", async () => {
    mockExam(new mongoose.Types.ObjectId());

    await expect(
      getExamAnalytics(examId.toString(), teacherId.toString(), "teacher")
    ).rejects.toThrow(ForbiddenError);
  });

  it("keeps all-blank items in the denominator and breaks Band ties with objective scores for D", async () => {
    mockExam();
    async function* attempts() {
      for (const [index, points] of [16, 12, 14, 18, 11, 17].entries()) {
        yield {
          _id: new mongoose.Types.ObjectId(),
          answers: [{ questionId: q1, value: index === 3 || index === 5 ? "London" : "Berlin" }],
          scores: { overallBand: 6.5, listeningRaw: points },
        };
      }
    }
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnThis(), lean: vi.fn().mockReturnThis(), cursor: attempts,
    } as never);
    const result = await getExamAnalytics(examId.toString(), teacherId.toString(), "teacher");
    expect(result.sections[0]).toMatchObject({ totalQuestions: 12, correct: 2 });
    expect(result.sections[0].accuracy).toBeCloseTo(2 / 12);
    expect(result.allQuestionsAnalysis).toEqual(expect.arrayContaining([
      expect.objectContaining({ questionId: q2.toString(), blankRatePct: 100, accuracy: 0, totalSubmitted: 6 }),
      expect.objectContaining({
        questionId: q1.toString(), acceptedAnswer: "London", discriminationIndex: 1,
        topWrongAnswer: { value: "Berlin", count: 4, pct: 66.7 },
      }),
    ]));
  });

  it("aggregates section accuracy, hardest questions and band distribution", async () => {
    mockExam();
    async function* attemptCursor() {
      yield {
        _id: new mongoose.Types.ObjectId(),
        answers: [{ questionId: q1, value: "London" }],
        scores: { overallBand: 6.5 },
      };
      yield {
        _id: new mongoose.Types.ObjectId(),
        answers: [
          { questionId: q1, value: "Berlin" },
          { questionId: q2, value: "Paris" },
        ],
        scores: { overallBand: 7 },
      };
    }

    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockReturnValue({
          cursor: () => attemptCursor(),
        }),
      }),
    } as never);

    const result = await getExamAnalytics(examId.toString(), teacherId.toString(), "teacher");

    expect(result.totalAttempts).toBe(2);
    expect(result.sections).toHaveLength(1);
    expect(result.sections[0].answered).toBe(3);
    expect(result.sections[0].correct).toBe(2);
    expect(result.sections[0].accuracy).toBeCloseTo(2 / 4);
    expect(result.hardestQuestions[0].questionId).toBe(q1.toString());
    expect(result.bandDistribution).toEqual([
      { band: 6.5, count: 1 },
      { band: 7, count: 1 },
    ]);
    expect(result.averageOverallBand).toBe(6.8);
  });

  it("rejects invalid examId with BadRequestError", async () => {
    await expect(
      getExamAnalytics("not-an-id", teacherId.toString(), "teacher")
    ).rejects.toThrow(BadRequestError);
  });

  it("streams resultDetails via cursor, excludes writing from sections & hardestQuestions, respects wordLimit, and preserves removed question prompts", async () => {
    const wq1 = new mongoose.Types.ObjectId();
    const removedQ = new mongoose.Types.ObjectId();
    const group1Id = new mongoose.Types.ObjectId();

    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          _id: examId,
          title: "Full Mock",
          status: "published",
          createdBy: teacherId,
          sections: [
            {
              skill: "listening",
              part: 1,
              title: "Part 1",
              questionGroups: [
                {
                  _id: group1Id,
                  groupType: "form_completion",
                  config: { maxWords: 1 },
                  questions: [
                    {
                      _id: q1,
                      questionNumber: 1,
                      prompt: "Q1",
                      acceptedAnswers: ["London"],
                      points: 1,
                    },
                  ],
                },
              ],
            },
            {
              skill: "writing",
              part: 2,
              title: "Task 2",
              questionGroups: [
                {
                  groupType: "writing_task_2",
                  config: {},
                  questions: [
                    {
                      _id: wq1,
                      questionNumber: 1,
                      prompt: "Write essay",
                      acceptedAnswers: [],
                      points: 1,
                    },
                  ],
                },
              ],
            },
          ],
        }),
      }),
    } as never);

    async function* attemptCursor() {
      // Snapshot attempt: q1 wrong (wordLimit rejected), writing detail excluded, removedQ preserved
      yield {
        _id: new mongoose.Types.ObjectId(),
        scores: { overallBand: 7.0 },
        resultDetails: [
          {
            questionId: q1,
            questionNumber: 1,
            groupType: "form_completion",
            skill: "listening",
            studentAnswer: "London",
            acceptedAnswers: ["London"],
            isCorrect: true,
            prompt: "Q1",
          },
          {
            questionId: removedQ,
            questionNumber: 2,
            groupType: "form_completion",
            skill: "listening",
            studentAnswer: "Wrong",
            acceptedAnswers: ["Right"],
            isCorrect: false,
            prompt: "Legacy Removed Question",
          },
          {
            questionId: wq1,
            questionNumber: 1,
            groupType: "writing_task_2",
            skill: "writing",
            studentAnswer: "My essay...",
            acceptedAnswers: [],
            isCorrect: false,
            prompt: "Write essay",
          },
        ],
      };
      // Legacy attempt without resultDetails: falls back to buildResultDetails with maxWords=1 enforced!
      yield {
        _id: new mongoose.Types.ObjectId(),
        scores: { overallBand: 6.0 },
        answers: [
          { questionId: q1, value: "London city" }, // exceeds maxWords: 1 -> wrong!
          { questionId: wq1, value: "Essay 2" },
        ],
      };
    }

    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockReturnValue({
          cursor: () => attemptCursor(),
        }),
      }),
    } as never);

    const result = await getExamAnalytics(
      examId.toString(),
      teacherId.toString(),
      "teacher"
    );

    expect(result.totalAttempts).toBe(2);
    expect(result.averageOverallBand).toBe(6.5);
    // Writing section must NOT appear in objective sections
    expect(result.sections).toHaveLength(1);
    expect(result.sections[0].skill).toBe("listening");
    // q1 answered twice (1 right, 1 wordLimit-rejected), removedQ answered once (wrong) -> 1/3
    expect(result.sections[0].answered).toBe(3);
    expect(result.sections[0].correct).toBe(1);
    expect(result.sections[0].accuracy).toBeCloseTo(1 / 3);
    // Writing question must NOT appear in hardestQuestions; removedQ keeps snapshot prompt
    expect(result.hardestQuestions.map((q) => q.questionId)).not.toContain(
      wq1.toString()
    );
    const removedEntry = result.hardestQuestions.find(
      (q) => q.questionId === removedQ.toString()
    );
    expect(removedEntry?.prompt).toBe("Legacy Removed Question");
    expect(removedEntry?.accuracy).toBe(0);

    const q1Entry = result.hardestQuestions.find(
      (q) => q.questionId === q1.toString()
    );
    expect(q1Entry?.answered).toBe(2);
    expect(q1Entry?.correct).toBe(1);
  });
});

describe("getClassAnalytics", () => {
  const teacherId = new mongoose.Types.ObjectId();
  const classId = new mongoose.Types.ObjectId();
  const studentId = new mongoose.Types.ObjectId();

  it("throws ForbiddenError for a non-owner teacher", async () => {
    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          _id: classId,
          teacherId: new mongoose.Types.ObjectId(),
          students: [],
        }),
      }),
    } as never);

    await expect(
      getClassAnalytics(classId.toString(), teacherId.toString(), "teacher")
    ).rejects.toThrow(ForbiddenError);
  });

  it("computes per-student and class skill averages", async () => {
    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          _id: classId,
          name: "IELTS 10A",
          code: "ABC123",
          teacherId,
          students: [studentId],
        }),
      }),
    } as never);
    vi.spyOn(UserModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([
          { _id: studentId, fullName: "Student One", email: "s1@test.com" },
        ]),
      }),
    } as never);
    async function* attemptCursor() {
      yield {
        studentId,
        scores: { listeningBand: 6.5, readingBand: 6, writingBand: 5.5, overallBand: 6 },
      };
      yield { studentId, scores: { listeningBand: 7.5, overallBand: 7 } };
    }
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        populate: vi.fn().mockReturnThis(),
        lean: vi.fn().mockReturnValue({
          cursor: () => attemptCursor(),
        }),
      }),
    } as never);

    const result = await getClassAnalytics(classId.toString(), teacherId.toString(), "teacher");

    expect(result.class.name).toBe("IELTS 10A");
    expect(result.totalStudents).toBe(1);
    expect(result.students[0].listening).toBe(7);
    expect(result.students[0].reading).toBe(6);
    expect(result.students[0].overall).toBe(6.5);
    expect(result.classAverages.listening).toBe(7);
    expect(result.classAverages.overall).toBe(6.5);
  });

  it("rejects invalid classId and early-returns for empty classes", async () => {
    await expect(
      getClassAnalytics("bad-class-id", teacherId.toString(), "teacher")
    ).rejects.toThrow(BadRequestError);

    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          _id: classId,
          name: "Empty Class",
          code: "EMPTY",
          teacherId,
          students: [],
        }),
      }),
    } as never);
    const userFindSpy = vi.spyOn(UserModel, "find");
    const attemptFindSpy = vi.spyOn(AttemptModel, "find");

    const result = await getClassAnalytics(
      classId.toString(),
      teacherId.toString(),
      "teacher"
    );

    expect(result).toMatchObject({
      class: { id: classId.toString(), name: "Empty Class", code: "EMPTY" },
      totalStudents: 0,
      classAverages: { listening: null, reading: null, writing: null, overall: null },
      students: [],
    });
    expect(userFindSpy).not.toHaveBeenCalled();
    expect(attemptFindSpy).not.toHaveBeenCalled();
  });

  it("streams class attempts via cursor and preserves ClassStudentRow[]", async () => {
    const s2 = new mongoose.Types.ObjectId();
    vi.spyOn(ClassModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          _id: classId,
          name: "IELTS 10B",
          code: "XYZ",
          teacherId,
          students: [studentId, s2],
        }),
      }),
    } as never);
    vi.spyOn(UserModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue([
          { _id: studentId, fullName: "One", email: "1@test.com" },
          { _id: s2, fullName: "Two", email: "2@test.com" },
        ]),
      }),
    } as never);

    async function* attemptCursor() {
      yield { studentId, scores: { writingBand: 6.5, overallBand: 6.5 } };
    }

    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        populate: vi.fn().mockReturnThis(),
        lean: vi.fn().mockReturnValue({
          cursor: () => attemptCursor(),
        }),
      }),
    } as never);

    const result = await getClassAnalytics(
      classId.toString(),
      teacherId.toString(),
      "teacher"
    );

    expect(result.students).toEqual([
      {
        student: { id: studentId.toString(), fullName: "One", email: "1@test.com" },
        attempts: 1,
        listening: null,
        reading: null,
        writing: 6.5,
        overall: 6.5,
      },
      {
        student: { id: s2.toString(), fullName: "Two", email: "2@test.com" },
        attempts: 0,
        listening: null,
        reading: null,
        writing: null,
        overall: null,
      },
    ]);
  });
});

describe("getStudentProgress", () => {
  const studentId = new mongoose.Types.ObjectId().toString();

  it("forces the authenticated student id and avoids claiming an overall gap from partial mocks", async () => {
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          _id: studentId,
          fullName: "Student One",
          email: "s1@test.com",
          role: "student",
          targetBand: 7,
        }),
      }),
    } as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        populate: vi.fn().mockReturnValue({
          sort: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              lean: vi.fn().mockResolvedValue([
                {
                  _id: new mongoose.Types.ObjectId(),
                  examId: { _id: new mongoose.Types.ObjectId(), title: "E1" },
                  submittedAt: new Date("2026-01-01"),
                  scores: { overallBand: 6, listeningBand: 6 },
                },
                {
                  _id: new mongoose.Types.ObjectId(),
                  examId: null,
                  submittedAt: new Date("2026-02-01"),
                  scores: { overallBand: 6.5, readingBand: 7 },
                },
              ]),
            }),
          }),
        }),
      }),
    } as never);

    const result = await getStudentProgress(
      { id: studentId, role: "student" },
      { studentId: "another-student", limit: 20 }
    );

    expect(result.studentId).toBe(studentId);
    expect(result.student).toEqual({
      id: studentId,
      fullName: "Student One",
      email: "s1@test.com",
    });
    expect(result.latest.overall).toBe(6.5);
    expect(result.latest.listening).toBe(6);
    expect(result.latest.reading).toBe(7);
    expect(result.deltaFromTarget).toBeNull();
    expect(result.points).toHaveLength(2);
  });

  it("lets a teacher view a student they assigned directly", async () => {
    const teacherId = new mongoose.Types.ObjectId().toString();
    vi.spyOn(ClassModel, "exists").mockResolvedValueOnce(null as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          _id: studentId,
          fullName: "Assigned Student",
          email: "assigned@test.com",
          role: "student",
          targetBand: 6.5,
        }),
      }),
    } as never);
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        populate: vi.fn().mockReturnValue({
          sort: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              lean: vi.fn().mockResolvedValue([]),
            }),
          }),
        }),
      }),
    } as never);

    const result = await getStudentProgress(
      { id: teacherId, role: "teacher" },
      { studentId }
    );

    expect(result.student.fullName).toBe("Assigned Student");
    expect(result.points).toHaveLength(0);
  });

  it("rejects a teacher who does not teach the student", async () => {
    const teacherId = new mongoose.Types.ObjectId().toString();
    vi.spyOn(ClassModel, "exists").mockResolvedValueOnce(null as never);
    vi.spyOn(AssignmentModel, "exists").mockResolvedValueOnce(null as never);

    await expect(
      getStudentProgress({ id: teacherId, role: "teacher" }, { studentId })
    ).rejects.toThrow(ForbiddenError);
  });

  it("queries latest attempts descending, returns chronological order, and includes practice raw score metadata", async () => {
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          _id: studentId,
          fullName: "Student One",
          email: "s1@test.com",
          role: "student",
          targetBand: 7.0,
        }),
      }),
    } as never);

    const leanMock = vi.fn().mockResolvedValue([
      {
        _id: new mongoose.Types.ObjectId(),
        examId: {
          _id: new mongoose.Types.ObjectId(),
          title: "Cam 18 Reading Passage 2",
          kind: "practice",
          scoringMode: "raw",
          sections: [{ skill: "reading", part: 2 }],
        },
        examKind: "practice",
        scoringMode: "raw",
        skills: ["reading"],
        submittedAt: new Date("2026-03-10T10:00:00Z"),
        scores: { readingRaw: 12 },
        questionCount: 13,
        totalPoints: 13,
        correctCount: 12,
        wrongCount: 1,
        blankCount: 0,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        examId: {
          _id: new mongoose.Types.ObjectId(),
          title: "Older Mock Exam",
          kind: "mock",
          scoringMode: "band",
          sections: [
            { skill: "listening", part: 1 },
            { skill: "reading", part: 1 },
          ],
        },
        examKind: "mock",
        scoringMode: "band",
        skills: ["listening", "reading"],
        submittedAt: new Date("2026-02-01T10:00:00Z"),
        scores: { listeningBand: 6.5, readingBand: 7.0, overallBand: 6.5 },
      },
    ]);
    const limitMock = vi.fn().mockReturnValue({ lean: leanMock });
    const sortMock = vi.fn().mockReturnValue({ limit: limitMock });
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        populate: vi.fn().mockReturnValue({
          sort: sortMock,
        }),
      }),
    } as never);

    const result = await getStudentProgress({ id: studentId, role: "student" }, {});

    expect(sortMock).toHaveBeenCalledWith({ submittedAt: -1, _id: -1 });
    expect(limitMock).toHaveBeenCalledWith(100);
    // Reversed back into chronological order: Older Mock first, newer Reading Passage 2 last.
    expect(result.points).toHaveLength(2);
    expect(result.points[0].examTitle).toBe("Older Mock Exam");
    expect(result.points[1]).toMatchObject({
      examTitle: "Cam 18 Reading Passage 2",
      examKind: "practice",
      scoringMode: "raw",
      skills: ["reading"],
      partLabels: ["Passage 2"],
      rawScore: 12,
      totalPoints: 13,
      correctCount: 12,
      wrongCount: 1,
      blankCount: 0,
      questionCount: 13,
      percentage: 92,
    });
    expect(result.latest.overall).toBe(6.5);
  });

  it("throws 400 STUDENT_ID_REQUIRED when teacher or admin omits studentId", async () => {
    const teacherId = new mongoose.Types.ObjectId().toString();

    await expect(
      getStudentProgress({ id: teacherId, role: "teacher" }, {})
    ).rejects.toMatchObject({
      statusCode: 400,
      errorCode: "STUDENT_ID_REQUIRED",
    });

    await expect(
      getStudentProgress({ id: teacherId, role: "admin" }, { studentId: "   " })
    ).rejects.toMatchObject({
      statusCode: 400,
      errorCode: "STUDENT_ID_REQUIRED",
    });
  });

  it("throws 400 INVALID_STUDENT_ID before checking teacher scope when studentId is malformed", async () => {
    const teacherId = new mongoose.Types.ObjectId().toString();
    const classExistsSpy = vi.spyOn(ClassModel, "exists");

    await expect(
      getStudentProgress(
        { id: teacherId, role: "teacher" },
        { studentId: "not-an-object-id" }
      )
    ).rejects.toMatchObject({
      statusCode: 400,
      errorCode: "INVALID_STUDENT_ID",
    });
    expect(classExistsSpy).not.toHaveBeenCalled();
  });
});
