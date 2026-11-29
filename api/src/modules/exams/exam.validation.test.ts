import { describe, expect, it } from "vitest";
import {
  CreateExamSchema,
  ListExamsSchema,
  QuestionGroupConfigSchema,
  UpdateExamMetadataSchema,
  UpdateExamSchema,
} from "./exam.validation.js";

const validBody = {
  title: "IELTS Academic Mock Test 01",
};

describe("CreateExamSchema", () => {
  it("accepts a valid payload and applies defaults", () => {
    const result = CreateExamSchema.safeParse({ body: validBody });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.body.durationMinutes).toBe(60);
      expect(result.data.body.sections).toEqual([]);
    }
  });

  it("accepts a valid section and applies questionGroups default", () => {
    const result = CreateExamSchema.safeParse({
      body: {
        ...validBody,
        sections: [{ skill: "reading", part: 1, title: "Passage 1" }],
      },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.body.sections[0]?.questionGroups).toEqual([]);
    }
  });

  it("rejects durationMinutes outside 10-180", () => {
    expect(
      CreateExamSchema.safeParse({ body: { ...validBody, durationMinutes: 5 } }).success
    ).toBe(false);
    expect(
      CreateExamSchema.safeParse({ body: { ...validBody, durationMinutes: 200 } }).success
    ).toBe(false);
  });

  it("rejects a title shorter than 3 characters and an invalid skill", () => {
    expect(CreateExamSchema.safeParse({ body: { title: "Hi" } }).success).toBe(false);
    expect(
      CreateExamSchema.safeParse({
        body: {
          ...validBody,
          sections: [{ skill: "invalid_skill", part: 1, title: "Section 1" }],
        },
      }).success
    ).toBe(false);
  });

  it("strips unknown keys from question group config (FIX-18)", () => {
    const result = CreateExamSchema.safeParse({
      body: {
        ...validBody,
        sections: [
          {
            skill: "reading",
            part: 1,
            title: "Passage 1",
            questionGroups: [
              {
                groupType: "summary_completion",
                config: { options: [{ id: "A", text: "alpha" }], foo: "bar" },
                questions: [],
              },
            ],
          },
        ],
      },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      const config = result.data.body.sections[0]?.questionGroups[0]?.config as Record<
        string,
        unknown
      >;
      expect(config.options).toBeDefined();
      expect(config.foo).toBeUndefined();
    }
  });

  it("rejects fractional question points (FIX-08)", () => {
    const result = CreateExamSchema.safeParse({
      body: {
        ...validBody,
        sections: [
          {
            skill: "reading",
            part: 1,
            title: "Passage 1",
            questionGroups: [
              {
                groupType: "summary_completion",
                config: {},
                questions: [{ questionNumber: 1, prompt: "Q", points: 1.5 }],
              },
            ],
          },
        ],
      },
    });

    expect(result.success).toBe(false);
  });
});

describe("UpdateExamSchema", () => {
  it("allows a partial body", () => {
    const result = UpdateExamSchema.safeParse({
      params: { id: "66e8641c262f3b9200000004" },
      body: { title: "Updated title" },
    });

    expect(result.success).toBe(true);
  });

  it("accepts the text-selection option", () => {
    const result = UpdateExamSchema.safeParse({
      params: { id: "66e8641c262f3b9200000004" },
      body: { disableTextSelection: true },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.body.disableTextSelection).toBe(true);
    }
  });

  it("does not inject schema defaults into a partial body (would wipe sections)", () => {
    const result = UpdateExamSchema.safeParse({
      params: { id: "66e8641c262f3b9200000004" },
      body: { title: "Updated title" },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.body.sections).toBeUndefined();
      expect(result.data.body.durationMinutes).toBeUndefined();
    }
  });

  it("rejects an invalid partial field", () => {
    const result = UpdateExamSchema.safeParse({
      params: { id: "66e8641c262f3b9200000004" },
      body: { durationMinutes: 5 },
    });

    expect(result.success).toBe(false);
  });

  it("validates listeningAudioMediaId as 24-hex ObjectId while allowing null or empty string", () => {
    const id = "66e8641c262f3b9200000004";
    expect(
      UpdateExamSchema.safeParse({
        params: { id },
        body: { listeningAudioMediaId: "66e8641c262f3b9200000099" },
      }).success
    ).toBe(true);
    expect(
      UpdateExamSchema.safeParse({
        params: { id },
        body: { listeningAudioMediaId: null },
      }).success
    ).toBe(true);
    expect(
      UpdateExamSchema.safeParse({
        params: { id },
        body: { listeningAudioMediaId: "" },
      }).success
    ).toBe(true);
    expect(
      UpdateExamSchema.safeParse({
        params: { id },
        body: { listeningAudioMediaId: "not-an-id" },
      }).success
    ).toBe(false);
  });
});

describe("UpdateExamMetadataSchema", () => {
  const id = "66e8641c262f3b9200000004";

  it("accepts valid 24-hex listeningAudioMediaId, null, and empty string", () => {
    expect(
      UpdateExamMetadataSchema.safeParse({
        params: { id },
        body: { listeningAudioMediaId: "66e8641c262f3b9200000099" },
      }).success
    ).toBe(true);
    expect(
      UpdateExamMetadataSchema.safeParse({
        params: { id },
        body: { listeningAudioMediaId: null },
      }).success
    ).toBe(true);
    expect(
      UpdateExamMetadataSchema.safeParse({
        params: { id },
        body: { listeningAudioMediaId: "" },
      }).success
    ).toBe(true);
  });

  it("rejects non-ObjectId listeningAudioMediaId such as 'not-an-id' (T1-1F)", () => {
    expect(
      UpdateExamMetadataSchema.safeParse({
        params: { id },
        body: { listeningAudioMediaId: "not-an-id" },
      }).success
    ).toBe(false);
  });
});

describe("ListExamsSchema", () => {
  it("coerces query strings and applies pagination defaults", () => {
    const result = ListExamsSchema.safeParse({ query: { status: "draft", page: "2", limit: "5" } });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.query.status).toBe("draft");
      expect(result.data.query.page).toBe(2);
      expect(result.data.query.limit).toBe(5);
    }
  });

  it("validates hasCollection boolean string enum", () => {
    expect(ListExamsSchema.safeParse({ query: { hasCollection: "true" } }).success).toBe(true);
    expect(ListExamsSchema.safeParse({ query: { hasCollection: "false" } }).success).toBe(true);
    expect(ListExamsSchema.safeParse({ query: { hasCollection: "maybe" } }).success).toBe(false);
  });
});

describe("QuestionGroupConfigSchema allowChangeAnswer", () => {
  it("accepts allowChangeAnswer: false", () => {
    const result = QuestionGroupConfigSchema.safeParse({ allowChangeAnswer: false });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.allowChangeAnswer).toBe(false);
    }
  });

  it("accepts allowChangeAnswer: true", () => {
    const result = QuestionGroupConfigSchema.safeParse({ allowChangeAnswer: true });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.allowChangeAnswer).toBe(true);
    }
  });
});
