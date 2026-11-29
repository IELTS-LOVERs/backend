import { describe, expect, it } from "vitest";
import {
  BulkCreateAssignmentSchema,
  CreateAssignmentSchema,
  ListAssignmentsQuerySchema,
  MyAssignmentsQuerySchema,
  UpdateAssignmentSchema,
} from "./assignment.validation.js";

describe("CreateAssignmentSchema", () => {
  it("accepts assigning to a class", () => {
    const result = CreateAssignmentSchema.safeParse({
      body: { examId: "66e8641c262f3b9200000004", classId: "66e8601c262f3b9200000002" },
    });

    expect(result.success).toBe(true);
  });

  it("accepts assigning directly to a student", () => {
    const result = CreateAssignmentSchema.safeParse({
      body: { examId: "66e8641c262f3b9200000004", studentId: "66e85d1c262f3b9200000001" },
    });

    expect(result.success).toBe(true);
  });

  it("rejects when neither classId nor studentId is provided", () => {
    const result = CreateAssignmentSchema.safeParse({
      body: { examId: "66e8641c262f3b9200000004" },
    });

    expect(result.success).toBe(false);
  });

  it("rejects when both classId and studentId are provided simultaneously", () => {
    const result = CreateAssignmentSchema.safeParse({
      body: {
        examId: "66e8641c262f3b9200000004",
        classId: "66e8601c262f3b9200000002",
        studentId: "66e85d1c262f3b9200000001",
      },
    });

    expect(result.success).toBe(false);
  });

  it("rejects invalid ObjectId strings", () => {
    const result = CreateAssignmentSchema.safeParse({
      body: { examId: "not-an-object-id", classId: "66e8601c262f3b9200000002" },
    });

    expect(result.success).toBe(false);
  });

  it("rejects an invalid deadline format", () => {
    const result = CreateAssignmentSchema.safeParse({
      body: {
        examId: "66e8641c262f3b9200000004",
        classId: "66e8601c262f3b9200000002",
        deadline: "30-09-2026",
      },
    });

    expect(result.success).toBe(false);
  });
});

describe("UpdateAssignmentSchema", () => {
  const id = "66e8641c262f3b9200000004";

  it("accepts extending the deadline", () => {
    const result = UpdateAssignmentSchema.safeParse({
      params: { id },
      body: { deadline: "2026-12-01T00:00:00.000Z" },
    });
    expect(result.success).toBe(true);
  });

  it("accepts clearing the deadline with null", () => {
    const result = UpdateAssignmentSchema.safeParse({
      params: { id },
      body: { deadline: null },
    });
    expect(result.success).toBe(true);
  });

  it("accepts archiving the assignment", () => {
    const result = UpdateAssignmentSchema.safeParse({
      params: { id },
      body: { status: "archived" },
    });
    expect(result.success).toBe(true);
  });

  it("rejects an invalid assignment id param", () => {
    const result = UpdateAssignmentSchema.safeParse({
      params: { id: "bad-id" },
      body: { status: "archived" },
    });
    expect(result.success).toBe(false);
  });

  it("rejects an empty update payload", () => {
    const result = UpdateAssignmentSchema.safeParse({ params: { id }, body: {} });
    expect(result.success).toBe(false);
  });

  it("rejects an invalid deadline format", () => {
    const result = UpdateAssignmentSchema.safeParse({
      params: { id },
      body: { deadline: "30-09-2026" },
    });
    expect(result.success).toBe(false);
  });

  it("rejects an unknown status", () => {
    const result = UpdateAssignmentSchema.safeParse({
      params: { id },
      body: { status: "published" },
    });
    expect(result.success).toBe(false);
  });
});

describe("ListAssignmentsQuerySchema", () => {
  it("applies defaults for page and limit", () => {
    const result = ListAssignmentsQuerySchema.safeParse({
      query: {},
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.query.page).toBe(1);
      expect(result.data.query.limit).toBe(20);
    }
  });

  it("coerces and accepts valid classId, status, page, and limit", () => {
    const result = ListAssignmentsQuerySchema.safeParse({
      query: {
        classId: "66e8601c262f3b9200000002",
        status: "archived",
        page: "2",
        limit: "50",
      },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.query.classId).toBe("66e8601c262f3b9200000002");
      expect(result.data.query.status).toBe("archived");
      expect(result.data.query.page).toBe(2);
      expect(result.data.query.limit).toBe(50);
    }
  });

  it("rejects invalid status or malformed classId", () => {
    expect(
      ListAssignmentsQuerySchema.safeParse({ query: { status: "published" } }).success
    ).toBe(false);
    expect(
      ListAssignmentsQuerySchema.safeParse({ query: { classId: "bad-id" } }).success
    ).toBe(false);
  });

  it("rejects invalid page or limit", () => {
    const result = ListAssignmentsQuerySchema.safeParse({
      query: {
        page: "0",
        limit: "101",
      },
    });

    expect(result.success).toBe(false);
  });
});

describe("MyAssignmentsQuerySchema", () => {
  it("rejects malformed classId", () => {
    expect(
      MyAssignmentsQuerySchema.safeParse({ query: { classId: "bad-id" } }).success
    ).toBe(false);
    expect(
      MyAssignmentsQuerySchema.safeParse({
        query: { classId: "66e8601c262f3b9200000002" },
      }).success
    ).toBe(true);
  });
});

describe("BulkCreateAssignmentSchema", () => {
  it("accepts a valid bulk payload and applies defaults", () => {
    const result = BulkCreateAssignmentSchema.safeParse({
      body: {
        examId: "66e8641c262f3b9200000004",
        classIds: ["66e8601c262f3b9200000002", "66e8601c262f3b9200000003"],
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.body.maxAttempts).toBe(1);
      expect(result.data.body.shuffleQuestions).toBe(false);
      expect(result.data.body.showScoreAfterSubmit).toBe(true);
    }
  });

  it("rejects empty classIds, >50 classIds, or malformed ObjectIds", () => {
    expect(
      BulkCreateAssignmentSchema.safeParse({
        body: { examId: "66e8641c262f3b9200000004", classIds: [] },
      }).success
    ).toBe(false);
    expect(
      BulkCreateAssignmentSchema.safeParse({
        body: {
          examId: "66e8641c262f3b9200000004",
          classIds: Array.from({ length: 51 }, () => "66e8601c262f3b9200000002"),
        },
      }).success
    ).toBe(false);
    expect(
      BulkCreateAssignmentSchema.safeParse({
        body: { examId: "66e8641c262f3b9200000004", classIds: ["bad-id"] },
      }).success
    ).toBe(false);
  });
});
