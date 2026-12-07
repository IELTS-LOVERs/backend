import { describe, expect, it } from "vitest";
import {
  AutosaveAnswersSchema,
  GetMyAttemptsSchema,
  ListSubmissionsSchema,
  StartAttemptSchema,
} from "./attempt.validation.js";

describe("StartAttemptSchema", () => {
  it("accepts a start payload with only examId", () => {
    const result = StartAttemptSchema.safeParse({
      body: { examId: "66e8641c262f3b9200000004" },
    });

    expect(result.success).toBe(true);
  });

  it("accepts an optional assignmentId", () => {
    const result = StartAttemptSchema.safeParse({
      body: {
        examId: "66e8641c262f3b9200000004",
        assignmentId: "66e8651c262f3b9200000005",
      },
    });

    expect(result.success).toBe(true);
  });

  it("rejects a missing or malformed examId / assignmentId", () => {
    expect(StartAttemptSchema.safeParse({ body: {} }).success).toBe(false);
    expect(StartAttemptSchema.safeParse({ body: { examId: "" } }).success).toBe(false);
    expect(StartAttemptSchema.safeParse({ body: { examId: "bad-id" } }).success).toBe(false);
    expect(
      StartAttemptSchema.safeParse({
        body: { examId: "66e8641c262f3b9200000004", assignmentId: "bad-id" },
      }).success
    ).toBe(false);
  });
});

describe("AutosaveAnswersSchema", () => {
  it("accepts a valid answers payload", () => {
    const result = AutosaveAnswersSchema.safeParse({
      params: { id: "66e8661c262f3b9200000006" },
      body: {
        answers: [{ questionId: "66e8621c262f3b9200000003", value: "London" }],
      },
    });

    expect(result.success).toBe(true);
  });

  it("rejects answers with a non-string value", () => {
    const result = AutosaveAnswersSchema.safeParse({
      params: { id: "66e8661c262f3b9200000006" },
      body: {
        answers: [{ questionId: "66e8621c262f3b9200000003", value: 42 }],
      },
    });

    expect(result.success).toBe(false);
  });

  it("rejects a missing answers array", () => {
    const result = AutosaveAnswersSchema.safeParse({
      params: { id: "66e8661c262f3b9200000006" },
      body: {},
    });

    expect(result.success).toBe(false);
  });

  it("rejects a missing or non-ObjectId attempt id / questionId", () => {
    const result = AutosaveAnswersSchema.safeParse({
      params: {},
      body: { answers: [] },
    });

    expect(result.success).toBe(false);
    expect(
      AutosaveAnswersSchema.safeParse({
        params: { id: "not-object-id" },
        body: { answers: [] },
      }).success
    ).toBe(false);
    expect(
      AutosaveAnswersSchema.safeParse({
        params: { id: "66e8661c262f3b9200000006" },
        body: { answers: [{ questionId: "q-1", value: "London" }] },
      }).success
    ).toBe(false);
  });
});

describe("GetMyAttemptsSchema", () => {
  it("applies defaults for page and limit", () => {
    const result = GetMyAttemptsSchema.safeParse({ query: {} });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.query.page).toBe(1);
      expect(result.data.query.limit).toBe(10);
    }
  });

  it("coerces string numbers for pagination", () => {
    const result = GetMyAttemptsSchema.safeParse({
      query: { page: "2", limit: "25", status: "submitted" },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.query.page).toBe(2);
      expect(result.data.query.limit).toBe(25);
      expect(result.data.query.status).toBe("submitted");
    }
  });

  it("rejects invalid status", () => {
    const result = GetMyAttemptsSchema.safeParse({
      query: { status: "invalid_status" },
    });
    expect(result.success).toBe(false);
    expect(
      GetMyAttemptsSchema.safeParse({ query: { status: "submitted,bad" } }).success
    ).toBe(false);
    expect(GetMyAttemptsSchema.safeParse({ query: { status: "," } }).success).toBe(
      false
    );
  });

  it("supports comma-separated multi-status filter", () => {
    const result = GetMyAttemptsSchema.safeParse({
      query: { status: " submitted , expired " },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.query.status).toBe("submitted,expired");
    }
  });

  it("accepts optional examKind, skill, and trimmed search filters", () => {
    const result = GetMyAttemptsSchema.safeParse({
      query: {
        examKind: "practice",
        skill: "reading",
        search: "  Cam 18  ",
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.query.examKind).toBe("practice");
      expect(result.data.query.skill).toBe("reading");
      expect(result.data.query.search).toBe("Cam 18");
    }
  });

  it("accepts speaking skill and rejects invalid examKind, skill, or oversized search", () => {
    expect(
      GetMyAttemptsSchema.safeParse({ query: { skill: "speaking" } }).success
    ).toBe(true);
    expect(
      GetMyAttemptsSchema.safeParse({ query: { examKind: "quiz" } }).success
    ).toBe(false);
    expect(
      GetMyAttemptsSchema.safeParse({ query: { skill: "unknown" } }).success
    ).toBe(false);
    expect(
      GetMyAttemptsSchema.safeParse({ query: { search: "x".repeat(121) } }).success
    ).toBe(false);
  });
});

describe("ListSubmissionsSchema", () => {
  it("rejects non-24-hex classId, studentId, and examId", () => {
    expect(
      ListSubmissionsSchema.safeParse({ query: { classId: "bad" } }).success
    ).toBe(false);
    expect(
      ListSubmissionsSchema.safeParse({ query: { studentId: "bad" } }).success
    ).toBe(false);
    expect(
      ListSubmissionsSchema.safeParse({ query: { examId: "bad" } }).success
    ).toBe(false);
    expect(
      ListSubmissionsSchema.safeParse({
        query: {
          classId: "66e8641c262f3b9200000004",
          studentId: "66e8651c262f3b9200000005",
          examId: "66e8661c262f3b9200000006",
          gradingStatus: "pending_writing",
        },
      }).success
    ).toBe(true);
  });

  it("validates gradingStatus enum values", () => {
    for (const gradingStatus of ["all", "pending_writing", "graded"]) {
      expect(
        ListSubmissionsSchema.safeParse({ query: { gradingStatus } }).success
      ).toBe(true);
    }
    expect(
      ListSubmissionsSchema.safeParse({ query: { gradingStatus: "ungraded" } }).success
    ).toBe(false);
  });
});

