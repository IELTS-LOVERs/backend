import mongoose from "mongoose";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExamEventModel } from "../modules/anti-cheat/exam-event.model.js";
import { AssignmentModel } from "../modules/assignments/assignment.model.js";
import {
  buildResultDetails,
  collectExamQuestionBuckets,
  gradeGroupedQuestionsDetailed,
} from "../modules/attempts/attempt-grading.js";
import { AttemptModel } from "../modules/attempts/attempt.model.js";
import type { RawExamObject } from "../modules/attempts/attempt.types.js";
import { ClassModel } from "../modules/classes/class.model.js";
import { CollectionModel } from "../modules/collections/collection.model.js";
import { ExamModel } from "../modules/exams/exam.model.js";
import { WritingReviewModel } from "../modules/grading/writing-review.model.js";
import { MediaModel } from "../modules/media/media.model.js";
import { QuestionModel } from "../modules/questions/question.model.js";
import { UserModel } from "../modules/users/user.model.js";
import { StudentWarningModel } from "../modules/warnings/warning.model.js";
import {
  buildAttemptAnswersForRawTargets,
  buildDemoExamDocuments,
  buildE2ECleanupPredicates,
  cleanE2ERecords,
  DEMO_ATTEMPT_SPECS,
  DEMO_CLASSES,
  DEMO_CLASS_CODE_REGEX,
  DEMO_STUDENTS,
  demoId,
  parseCliFlags,
  runSeedDemo,
  seedDemoData,
} from "./seed-demo.js";

function mockFindLean<T>(rows: T[]) {
  return {
    select: vi.fn().mockReturnValue({
      lean: vi.fn().mockResolvedValue(rows),
    }),
  } as never;
}

describe("seed-demo helpers", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("parses CLI flags safely with default no-clean mode", () => {
    expect(parseCliFlags([])).toEqual({ cleanE2e: false, cleanOnly: false });
    expect(parseCliFlags(["--clean-e2e"])).toEqual({ cleanE2e: true, cleanOnly: false });
    expect(parseCliFlags(["--clean-only"])).toEqual({ cleanE2e: true, cleanOnly: true });
    expect(parseCliFlags(["--clean-e2e", "--clean-only"])).toEqual({
      cleanE2e: true,
      cleanOnly: true,
    });
  });

  it("generates deterministic 24-hex ObjectIds scoped by namespace and index", () => {
    const id1a = demoId("student", 1);
    const id1b = demoId("student", 1);
    const id2 = demoId("student", 2);
    const class1 = demoId("class", 1);

    expect(id1a.toString()).toBe(id1b.toString());
    expect(id1a.toString()).not.toBe(id2.toString());
    expect(id1a.toString()).not.toBe(class1.toString());
    expect(id1a.toString()).toMatch(/^67de[0-9a-f]{20}$/);

    expect(() => demoId("student", -1)).toThrow();
    expect(() => demoId("student", 1.5)).toThrow();
  });

  it("defines 10 Vietnamese students and 3 classes with valid CLASS_CODE_ALPHABET codes", () => {
    expect(DEMO_STUDENTS).toHaveLength(10);
    for (const student of DEMO_STUDENTS) {
      expect(student.email).toMatch(/^demo\.[a-z0-9-]+@ielts\.vn$/);
      expect(student.targetBand).toBeGreaterThanOrEqual(6.0);
      expect(student.targetBand).toBeLessThanOrEqual(8.0);
    }

    expect(DEMO_CLASSES).toHaveLength(3);
    for (const cls of DEMO_CLASSES) {
      expect(cls.code).toMatch(DEMO_CLASS_CODE_REGEX);
      expect(cls.code).not.toMatch(/[0O1IL]/);
    }
    expect(DEMO_CLASSES[0].studentIndexes).toHaveLength(6);
    expect(DEMO_CLASSES[1].studentIndexes).toHaveLength(4);
    expect(DEMO_CLASSES[2].studentIndexes).toHaveLength(0);
  });

  it("builds 3 deterministic, publish-ready exams with continuous numbering and matching answers", () => {
    const teacherId = new mongoose.Types.ObjectId("66a000000000000000000001");
    const anchor = new Date("2026-11-28T06:00:00.000Z").getTime();

    const examsRun1 = buildDemoExamDocuments(teacherId, anchor);
    const examsRun2 = buildDemoExamDocuments(teacherId, anchor);

    expect(examsRun1).toHaveLength(3);

    examsRun1.forEach((exam, idx) => {
      expect(exam._id.toString()).toBe(examsRun2[idx]._id.toString());
      expect(exam.status).toBe("published");
      expect(exam.kind).toBe("mock");
      expect(exam.scoringMode).toBe("band");
      expect(exam.bandConversion.mode).toBe("custom");
      expect(exam.createdAt.getTime()).toBeLessThan(anchor);

      const qIds1 = exam.sections.flatMap((s) =>
        s.questionGroups.flatMap((g) => g.questions.map((q) => q._id.toString()))
      );
      const qIds2 = examsRun2[idx].sections.flatMap((s) =>
        s.questionGroups.flatMap((g) => g.questions.map((q) => q._id.toString()))
      );
      expect(qIds1).toEqual(qIds2);

      // Verify buildAttemptAnswersForRawTargets hits exact Listening/Reading raw targets
      const savedAt = new Date(anchor - 2 * 60 * 60 * 1000);
      const answers = buildAttemptAnswersForRawTargets(
        exam,
        4,
        5,
        idx + 1,
        { task1: "Task 1 sample", task2: "Task 2 sample" },
        savedAt
      );
      const buckets = collectExamQuestionBuckets(exam as unknown as RawExamObject);
      const lRes = gradeGroupedQuestionsDetailed(answers, buckets.listeningGrouped);
      const rRes = gradeGroupedQuestionsDetailed(answers, buckets.readingGrouped);
      const snapshot = buildResultDetails(exam as unknown as RawExamObject, answers);

      expect(lRes.rawScore).toBe(4);
      expect(rRes.rawScore).toBe(5);
      expect(snapshot.questionCount).toBe(12);
      expect(snapshot.details.length).toBe(14);
    });
  });

  it("places 3 pending Writing (1 suspicious) and 2 graded attempts in top 5 newest", () => {
    const sorted = [...DEMO_ATTEMPT_SPECS].sort(
      (a, b) => a.submittedOffsetMs - b.submittedOffsetMs
    );
    const top5 = sorted.slice(0, 5);
    const pendingInTop5 = top5.filter((a) => !a.grading);
    const gradedInTop5 = top5.filter((a) => Boolean(a.grading));
    const suspiciousInTop5 = top5.filter((a) => Boolean(a.suspicious));

    expect(pendingInTop5).toHaveLength(3);
    expect(gradedInTop5).toHaveLength(2);
    expect(suspiciousInTop5).toHaveLength(1);
    expect(suspiciousInTop5[0].events?.length).toBeGreaterThanOrEqual(3);
  });

  it("keeps --clean-e2e predicates isolated from seed.ts baseline and seed-demo.ts records", () => {
    const p = buildE2ECleanupPredicates();
    const userRegex = p.userFilter.email as RegExp;
    const examOr = p.examFilter.$or as Array<Record<string, RegExp>>;
    const classOr = p.classFilter.$or as Array<Record<string, RegExp>>;
    const collectionNameRegex = p.collectionRootFilter.name as RegExp;
    const questionOr = p.questionFilter.$or as Array<Record<string, RegExp>>;
    const matchesQuestionFilter = (doc: { instructions: string; questions: Array<{ prompt: string }> }) =>
      questionOr.some(
        (clause) =>
          (clause.instructions ? clause.instructions.test(doc.instructions) : false) ||
          (clause["questions.prompt"]
            ? doc.questions.some((q) => clause["questions.prompt"].test(q.prompt))
            : false)
      );

    // Matches E2E patterns (including underscored E2E_* tokens)
    expect(userRegex.test("e2e-123@e2e.test")).toBe(true);
    expect(examOr[0].title.test("E2E Authoring exam-1")).toBe(true);
    expect(examOr[0].title.test("E2E_EXAM_TITLE")).toBe(true);
    expect(examOr[1].description.test("Đề E2E được tạo tự động")).toBe(true);
    expect(classOr[0].name.test("E2E Class cls-1")).toBe(true);
    expect(classOr[0].name.test("E2E_CLASS_NAME")).toBe(true);
    expect(classOr[1].name.test("Hidden Score Class 1")).toBe(true);
    expect(classOr[1].name.test("Hidden Raw Class 1")).toBe(true);
    expect(collectionNameRegex.test("E2E Collection 1")).toBe(true);
    expect(collectionNameRegex.test("E2E_COLLECTION_1")).toBe(true);
    expect(p.warningReasonRegex.test("Nhắc nhở E2E: nộp bài")).toBe(true);

    // Regression: questionFilter must match underscored E2E_* tokens from Playwright specs
    expect(
      matchesQuestionFilter({
        instructions:
          "Do the following statements agree with the information given in the reading passage?E2E_RICHDOC_INSTR qbank-123\nWrite TRUE, FALSE or NOT GIVEN.",
        questions: [{ prompt: "Sample statement" }],
      })
    ).toBe(true);
    expect(
      matchesQuestionFilter({
        instructions: "Choose the correct letter.",
        questions: [{ prompt: "E2E_QBANK_PROMPT q-123 EDITED" }],
      })
    ).toBe(true);
    expect(
      matchesQuestionFilter({
        instructions: "Write at least 250 words.",
        questions: [{ prompt: "E2E_WRITING_PROMPT w-123" }],
      })
    ).toBe(true);
    expect(
      matchesQuestionFilter({
        instructions: "prefix_E2E_suffix",
        questions: [{ prompt: "Plain prompt" }],
      })
    ).toBe(true);
    expect(
      matchesQuestionFilter({
        instructions: "Plain instructions",
        questions: [{ prompt: "Question [e2e-456]" }],
      })
    ).toBe(true);

    // Does NOT match seed.ts baseline
    for (const email of [
      "admin@ielts.com",
      "teacher@ielts.com",
      "student1@ielts.com",
      "student2@ielts.com",
    ]) {
      expect(userRegex.test(email)).toBe(false);
    }
    expect(
      classOr.some(
        (c) => c.name?.test("IELTS Intensive K12") || c.description?.test("Lớp ôn cấp tốc mục tiêu 7.0")
      )
    ).toBe(false);
    expect(
      examOr.some(
        (e) =>
          e.title?.test("IELTS Academic Mock Test 01") ||
          e.description?.test("Đề thi mẫu đầy đủ 3 kỹ năng Listening, Reading, Writing.")
      )
    ).toBe(false);
    const seedBaselineQuestions = [
      {
        instructions: "Complete the notes below. Write ONE WORD for each answer.",
        questions: [{ prompt: "City: [1]" }],
      },
      {
        instructions: "Choose the correct letter, A, B or C.",
        questions: [{ prompt: "What time does the museum tour start?" }],
      },
      {
        instructions: "Do the following statements agree with the information given in the passage?",
        questions: [{ prompt: "The museum is open on Mondays." }],
      },
      {
        instructions: "Choose the correct heading for Paragraph A from the list below.",
        questions: [{ prompt: "Paragraph A" }],
      },
      {
        instructions: "You should spend about 20 minutes on this task. Write at least 150 words.",
        questions: [
          {
            prompt:
              "The chart below shows the number of international students in three countries between 2000 and 2020. Summarise the information by selecting and reporting the main features, and make comparisons where relevant.",
          },
        ],
      },
    ];
    for (const qDoc of seedBaselineQuestions) {
      expect(matchesQuestionFilter(qDoc)).toBe(false);
    }

    // Does NOT match any seed-demo.ts entity
    for (const student of DEMO_STUDENTS) {
      expect(userRegex.test(student.email)).toBe(false);
    }
    for (const cls of DEMO_CLASSES) {
      expect(
        classOr.some((c) => c.name?.test(cls.name) || c.description?.test(cls.description))
      ).toBe(false);
    }
    const demoExams = buildDemoExamDocuments(new mongoose.Types.ObjectId(), Date.now());
    for (const exam of demoExams) {
      expect(
        examOr.some((e) => e.title?.test(exam.title) || e.description?.test(exam.description))
      ).toBe(false);
      expect(collectionNameRegex.test(exam.curriculum.collectionName)).toBe(false);
      for (const section of exam.sections) {
        for (const group of section.questionGroups) {
          expect(matchesQuestionFilter(group)).toBe(false);
        }
      }
    }
  });

  it("cascades E2E cleanup including descendant collections without empty $or errors", async () => {
    const e2eUserId = new mongoose.Types.ObjectId();
    const e2eExamId = new mongoose.Types.ObjectId();
    const e2eClassId = new mongoose.Types.ObjectId();
    const rootColId = new mongoose.Types.ObjectId();
    const childColId = new mongoose.Types.ObjectId();
    const e2eQuestionId = new mongoose.Types.ObjectId();
    const e2eMediaId = new mongoose.Types.ObjectId();
    const e2eAssignmentId = new mongoose.Types.ObjectId();
    const e2eAttemptId = new mongoose.Types.ObjectId();

    vi.spyOn(UserModel, "find").mockReturnValueOnce(mockFindLean([{ _id: e2eUserId }]));
    vi.spyOn(ExamModel, "find").mockReturnValueOnce(mockFindLean([{ _id: e2eExamId }]));
    vi.spyOn(ClassModel, "find").mockReturnValueOnce(mockFindLean([{ _id: e2eClassId }]));
    vi.spyOn(CollectionModel, "find")
      .mockReturnValueOnce(mockFindLean([{ _id: rootColId }]))
      .mockReturnValueOnce(mockFindLean([{ _id: childColId }]))
      .mockReturnValueOnce(mockFindLean([]));
    vi.spyOn(QuestionModel, "find").mockReturnValueOnce(mockFindLean([{ _id: e2eQuestionId }]));
    vi.spyOn(MediaModel, "find").mockReturnValueOnce(mockFindLean([{ _id: e2eMediaId }]));
    vi.spyOn(AssignmentModel, "find").mockReturnValueOnce(mockFindLean([{ _id: e2eAssignmentId }]));
    vi.spyOn(AttemptModel, "find").mockReturnValueOnce(mockFindLean([{ _id: e2eAttemptId }]));

    vi.spyOn(ExamEventModel, "deleteMany").mockResolvedValueOnce({ deletedCount: 2 } as never);
    vi.spyOn(WritingReviewModel, "deleteMany").mockResolvedValueOnce({ deletedCount: 1 } as never);
    vi.spyOn(AttemptModel, "deleteMany").mockResolvedValueOnce({ deletedCount: 1 } as never);
    vi.spyOn(StudentWarningModel, "deleteMany").mockResolvedValueOnce({ deletedCount: 1 } as never);
    vi.spyOn(AssignmentModel, "deleteMany").mockResolvedValueOnce({ deletedCount: 1 } as never);
    vi.spyOn(ClassModel, "deleteMany").mockResolvedValueOnce({ deletedCount: 1 } as never);
    const pullSpy = vi
      .spyOn(ClassModel, "updateMany")
      .mockResolvedValueOnce({ modifiedCount: 0 } as never);
    vi.spyOn(ExamModel, "deleteMany").mockResolvedValueOnce({ deletedCount: 1 } as never);
    const colDeleteSpy = vi
      .spyOn(CollectionModel, "deleteMany")
      .mockResolvedValueOnce({ deletedCount: 2 } as never);
    vi.spyOn(QuestionModel, "deleteMany").mockResolvedValueOnce({ deletedCount: 1 } as never);
    vi.spyOn(MediaModel, "deleteMany").mockResolvedValueOnce({ deletedCount: 1 } as never);
    vi.spyOn(UserModel, "deleteMany").mockResolvedValueOnce({ deletedCount: 1 } as never);

    const res = await cleanE2ERecords();

    expect(res).toEqual({
      deletedExamEvents: 2,
      deletedWritingReviews: 1,
      deletedAttempts: 1,
      deletedWarnings: 1,
      deletedAssignments: 1,
      deletedClasses: 1,
      deletedExams: 1,
      deletedCollections: 2,
      deletedQuestions: 1,
      deletedMedia: 1,
      deletedUsers: 1,
    });
    expect(colDeleteSpy).toHaveBeenCalledWith({
      _id: { $in: [rootColId, childColId] },
    });
    expect(pullSpy).toHaveBeenCalledWith(
      {},
      { $pull: { students: { $in: [e2eUserId] } } }
    );
  });

  it("handles empty E2E cleanup cleanly without invalid empty $or queries", async () => {
    vi.spyOn(UserModel, "find").mockReturnValueOnce(mockFindLean([]));
    vi.spyOn(ExamModel, "find").mockReturnValueOnce(mockFindLean([]));
    vi.spyOn(ClassModel, "find").mockReturnValueOnce(mockFindLean([]));
    vi.spyOn(CollectionModel, "find").mockReturnValueOnce(mockFindLean([]));
    vi.spyOn(QuestionModel, "find").mockReturnValueOnce(mockFindLean([]));
    vi.spyOn(MediaModel, "find").mockReturnValueOnce(mockFindLean([]));

    const warnDeleteSpy = vi
      .spyOn(StudentWarningModel, "deleteMany")
      .mockResolvedValueOnce({ deletedCount: 0 } as never);
    const attemptDeleteSpy = vi.spyOn(AttemptModel, "deleteMany");

    const res = await runSeedDemo({ cleanE2e: true, cleanOnly: true });

    expect(res.seeded).toBeUndefined();
    expect(res.cleaned?.deletedUsers).toBe(0);
    expect(warnDeleteSpy).toHaveBeenCalledTimes(1);
    expect(attemptDeleteSpy).not.toHaveBeenCalled();
  });

  it("fails fast if teacher@ielts.com baseline account is missing", async () => {
    vi.spyOn(UserModel, "findOne").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(null),
    } as never);

    await expect(seedDemoData()).rejects.toThrow(
      'Run "pnpm --dir backend/api run seed" first'
    );
  });
});
