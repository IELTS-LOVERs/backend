import { describe, expect, it } from "vitest";
import {
  CreateGradingClaimSchema,
  GradeWritingSchema,
  PendingGradingQuerySchema,
  ReleaseGradingClaimParamsSchema,
} from "./grading.validation.js";

function validPayload() {
  return {
    body: {
      attemptId: "66e8681c262f3b9200000007",
      task1: { score: 6, comment: "Bố cục rõ ràng." },
      task2: { score: 7 },
      generalFeedback: "Cần cải thiện từ vựng.",
    },
  };
}

describe("GradeWritingSchema", () => {
  it("accepts a valid grading payload", () => {
    expect(GradeWritingSchema.safeParse(validPayload()).success).toBe(true);
  });

  it("accepts missing optional comments and feedback", () => {
    const result = GradeWritingSchema.safeParse({
      body: {
        attemptId: "66e8681c262f3b9200000007",
        task1: { score: 5.5 },
        task2: { score: 8 },
      },
    });

    expect(result.success).toBe(true);
  });

  it("rejects scores above 9", () => {
    const result = GradeWritingSchema.safeParse({
      ...validPayload(),
      body: { ...validPayload().body, task2: { score: 9.5 } },
    });

    expect(result.success).toBe(false);
  });

  it("rejects scores below 0", () => {
    const result = GradeWritingSchema.safeParse({
      ...validPayload(),
      body: { ...validPayload().body, task1: { score: -0.5 } },
    });

    expect(result.success).toBe(false);
  });

  it("rejects scores that are not multiples of 0.5", () => {
    const result = GradeWritingSchema.safeParse({
      ...validPayload(),
      body: { ...validPayload().body, task1: { score: 6.3 } },
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((issue) => issue.message.includes("0.5"))).toBe(
        true
      );
    }
  });

  it("accepts half-band scores", () => {
    const result = GradeWritingSchema.safeParse({
      ...validPayload(),
      body: { ...validPayload().body, task1: { score: 6.5 }, task2: { score: 7 } },
    });

    expect(result.success).toBe(true);
  });

  it("rejects a missing attemptId", () => {
    const result = GradeWritingSchema.safeParse({
      body: {
        task1: { score: 6 },
        task2: { score: 7 },
      },
    });

    expect(result.success).toBe(false);
  });

  it("rejects an empty attemptId", () => {
    const result = GradeWritingSchema.safeParse({
      ...validPayload(),
      body: { ...validPayload().body, attemptId: "" },
    });

    expect(result.success).toBe(false);
  });

  it("rejects a non-ObjectId attemptId", () => {
    const result = GradeWritingSchema.safeParse({
      ...validPayload(),
      body: { ...validPayload().body, attemptId: "not-a-valid-object-id" },
    });

    expect(result.success).toBe(false);
  });

  it("accepts a grading payload with only task1 or only task2", () => {
    const task1Only = GradeWritingSchema.safeParse({
      body: {
        attemptId: "66e8681c262f3b9200000007",
        task1: { score: 6.5 },
      },
    });
    expect(task1Only.success).toBe(true);

    const task2Only = GradeWritingSchema.safeParse({
      body: {
        attemptId: "66e8681c262f3b9200000007",
        task2: { score: 7.0 },
      },
    });
    expect(task2Only.success).toBe(true);
  });

  it("rejects a grading payload when both task1 and task2 are omitted", () => {
    const result = GradeWritingSchema.safeParse({
      body: {
        attemptId: "66e8681c262f3b9200000007",
        generalFeedback: "Thiếu bài làm",
      },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0].message).toBe("Phải nhập điểm cho ít nhất một Task Writing");
    }
  });
});

describe("PendingGradingQuerySchema", () => {
  it("accepts empty query and valid optional filters", () => {
    expect(PendingGradingQuerySchema.safeParse({ query: {} }).success).toBe(true);

    const valid = PendingGradingQuerySchema.safeParse({
      query: {
        page: "2",
        limit: "25",
        classId: "66e8601c262f3b9200000002",
        examId: "66e8641c262f3b9200000004",
        search: "  Alice  ",
        suspicious: "true",
      },
    });
    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(valid.data.query.page).toBe(2);
      expect(valid.data.query.limit).toBe(25);
      expect(valid.data.query.search).toBe("Alice");
      expect(valid.data.query.suspicious).toBe("true");
    }
  });

  it("rejects invalid classId, examId, suspicious, limit, and oversized search", () => {
    expect(
      PendingGradingQuerySchema.safeParse({ query: { classId: "bad-id" } }).success
    ).toBe(false);
    expect(
      PendingGradingQuerySchema.safeParse({ query: { examId: "bad-id" } }).success
    ).toBe(false);
    expect(
      PendingGradingQuerySchema.safeParse({ query: { suspicious: "yes" } }).success
    ).toBe(false);
    expect(
      PendingGradingQuerySchema.safeParse({ query: { limit: "101" } }).success
    ).toBe(false);
    expect(
      PendingGradingQuerySchema.safeParse({ query: { search: "a".repeat(121) } }).success
    ).toBe(false);
  });

  it("accepts excludeClaimed true/false and rejects invalid values", () => {
    const ok = PendingGradingQuerySchema.safeParse({ query: { excludeClaimed: "true" } });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.query.excludeClaimed).toBe("true");
    }
    expect(
      PendingGradingQuerySchema.safeParse({ query: { excludeClaimed: "1" } }).success
    ).toBe(false);
  });
});

describe("GradeWritingSchema criteriaComments", () => {
  it("accepts and trims valid criteriaComments for task1 and task2", () => {
    const parsed = GradeWritingSchema.safeParse({
      body: {
        attemptId: "66e8681c262f3b9200000007",
        task1: {
          score: 6.5,
          criteriaComments: { ta: "  Good TA  ", cc: "Clear", lr: "Adequate", gra: "Few errors" },
        },
        task2: {
          score: 7.0,
          criteriaComments: { tr: "  Strong position  ", cc: "Logical", lr: "Natural", gra: "Varied" },
        },
      },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.body.task1?.criteriaComments?.ta).toBe("Good TA");
      expect(parsed.data.body.task2?.criteriaComments?.tr).toBe("Strong position");
    }
  });

  it("rejects criteriaComments exceeding 2000 characters", () => {
    const parsed = GradeWritingSchema.safeParse({
      body: {
        attemptId: "66e8681c262f3b9200000007",
        task1: {
          score: 6.5,
          criteriaComments: { ta: "a".repeat(2001) },
        },
      },
    });
    expect(parsed.success).toBe(false);
  });
});

describe("CreateGradingClaimSchema & ReleaseGradingClaimParamsSchema", () => {
  it("validates claim creation body and defaults kind to writing", () => {
    const ok = CreateGradingClaimSchema.safeParse({
      body: { attemptId: "66e8681c262f3b9200000007" },
    });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.body.kind).toBe("writing");
    }

    const speaking = CreateGradingClaimSchema.safeParse({
      body: { attemptId: "66e8681c262f3b9200000007", kind: "speaking" },
    });
    expect(speaking.success).toBe(true);

    expect(
      CreateGradingClaimSchema.safeParse({
        body: { attemptId: "bad-id", kind: "writing" },
      }).success
    ).toBe(false);

    expect(
      CreateGradingClaimSchema.safeParse({
        body: { attemptId: "66e8681c262f3b9200000007", kind: "reading" },
      }).success
    ).toBe(false);
  });

  it("validates claim release params", () => {
    expect(
      ReleaseGradingClaimParamsSchema.safeParse({
        params: { attemptId: "66e8681c262f3b9200000007", kind: "writing" },
      }).success
    ).toBe(true);

    expect(
      ReleaseGradingClaimParamsSchema.safeParse({
        params: { attemptId: "bad-id", kind: "writing" },
      }).success
    ).toBe(false);
  });
});
