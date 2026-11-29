import { describe, expect, it } from "vitest";
import { CatalogQuerySchema, WeeklyReportQuerySchema } from "./practice.validation.js";

describe("CatalogQuerySchema", () => {
  it("accepts bounded page and limit", () => {
    const res = CatalogQuerySchema.safeParse({
      query: { page: "2", limit: "50", skill: "reading" },
    });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.query.page).toBe(2);
      expect(res.data.query.limit).toBe(50);
    }
  });

  it("rejects out-of-range page and limit", () => {
    expect(CatalogQuerySchema.safeParse({ query: { page: "0" } }).success).toBe(false);
    expect(CatalogQuerySchema.safeParse({ query: { limit: "201" } }).success).toBe(false);
  });

  it("accepts valid questionType and status filters and rejects invalid ones", () => {
    expect(
      CatalogQuerySchema.safeParse({
        query: { questionType: "true_false_not_given", status: "in_progress" },
      }).success
    ).toBe(true);
    expect(
      CatalogQuerySchema.safeParse({
        query: { questionType: "nonexistent_type" },
      }).success
    ).toBe(false);
    expect(
      CatalogQuerySchema.safeParse({
        query: { status: "archived" },
      }).success
    ).toBe(false);
  });
});

describe("WeeklyReportQuerySchema", () => {
  it("validates 24-hex ObjectId for classId", () => {
    expect(
      WeeklyReportQuerySchema.safeParse({
        params: { classId: "66e8601c262f3b9200000002" },
        query: {},
      }).success
    ).toBe(true);
    expect(
      WeeklyReportQuerySchema.safeParse({
        params: { classId: "invalid-id" },
        query: {},
      }).success
    ).toBe(false);
  });
});
