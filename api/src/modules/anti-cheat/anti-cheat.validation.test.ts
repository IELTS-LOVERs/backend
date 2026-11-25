import { describe, expect, it } from "vitest";
import { LogExamEventSchema } from "./anti-cheat.validation.js";

function validPayload() {
  return {
    body: {
      attemptId: "66e8681c262f3b9200000007",
      type: "TAB_SWITCH",
      timestamp: "2026-09-18T10:00:00.000Z",
      metadata: { url: "https://example.com" },
    },
  };
}

describe("LogExamEventSchema", () => {
  it("accepts a valid event payload", () => {
    expect(LogExamEventSchema.safeParse(validPayload()).success).toBe(true);
  });

  it("accepts an event without optional timestamp and metadata", () => {
    const result = LogExamEventSchema.safeParse({
      body: {
        attemptId: "66e8681c262f3b9200000007",
        type: "PASTE",
      },
    });

    expect(result.success).toBe(true);
  });

  it("rejects an unknown event type", () => {
    const result = LogExamEventSchema.safeParse({
      ...validPayload(),
      body: { ...validPayload().body, type: "SCREENSHOT" },
    });

    expect(result.success).toBe(false);
  });

  it("rejects an invalid timestamp", () => {
    const result = LogExamEventSchema.safeParse({
      ...validPayload(),
      body: { ...validPayload().body, timestamp: "not-a-date" },
    });

    expect(result.success).toBe(false);
  });

  it("rejects a missing or non-ObjectId attemptId", () => {
    const result = LogExamEventSchema.safeParse({
      body: { type: "TAB_SWITCH" },
    });

    expect(result.success).toBe(false);
    expect(
      LogExamEventSchema.safeParse({
        body: { attemptId: "not-object-id", type: "TAB_SWITCH" },
      }).success
    ).toBe(false);
  });

  it("rejects oversized metadata payloads", () => {
    const tooManyKeys: Record<string, unknown> = {};
    for (let i = 0; i < 21; i += 1) {
      tooManyKeys[`k${i}`] = i;
    }
    expect(
      LogExamEventSchema.safeParse({
        body: {
          attemptId: "66e8681c262f3b9200000007",
          type: "TAB_SWITCH",
          metadata: tooManyKeys,
        },
      }).success
    ).toBe(false);

    expect(
      LogExamEventSchema.safeParse({
        body: {
          attemptId: "66e8681c262f3b9200000007",
          type: "TAB_SWITCH",
          metadata: { payload: "x".repeat(5000) },
        },
      }).success
    ).toBe(false);
  });

  it("accepts scalar metadata values and rejects nested objects, arrays, and non-finite numbers", () => {
    expect(
      LogExamEventSchema.safeParse({
        body: {
          attemptId: "66e8681c262f3b9200000007",
          type: "TAB_SWITCH",
          metadata: {
            reason: "focus_lost",
            count: 3,
            hidden: true,
            note: null,
          },
        },
      }).success
    ).toBe(true);

    expect(
      LogExamEventSchema.safeParse({
        body: {
          attemptId: "66e8681c262f3b9200000007",
          type: "TAB_SWITCH",
          metadata: { nested: { a: 1 } },
        },
      }).success
    ).toBe(false);

    expect(
      LogExamEventSchema.safeParse({
        body: {
          attemptId: "66e8681c262f3b9200000007",
          type: "TAB_SWITCH",
          metadata: { items: ["a", "b"] },
        },
      }).success
    ).toBe(false);

    expect(
      LogExamEventSchema.safeParse({
        body: {
          attemptId: "66e8681c262f3b9200000007",
          type: "TAB_SWITCH",
          metadata: { count: Number.POSITIVE_INFINITY },
        },
      }).success
    ).toBe(false);
  });
});
