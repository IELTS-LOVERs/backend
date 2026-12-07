import mongoose from "mongoose";
import { describe, expect, it } from "vitest";
import { ForbiddenError } from "../errors/AppError.js";
import {
  assertScoreVisible,
  canViewerSeeScore,
} from "./score-visibility.util.js";

describe("score-visibility.util", () => {
  describe("canViewerSeeScore", () => {
    it("hides scores from students when assignment.showScoreAfterSubmit is false", () => {
      const attempt = { assignmentId: new mongoose.Types.ObjectId() };
      const assignment = { showScoreAfterSubmit: false };

      expect(canViewerSeeScore({ id: "s1", role: "student" }, attempt, assignment)).toBe(false);
    });

    it("allows teachers and admins to see scores even when showScoreAfterSubmit is false", () => {
      const attempt = { assignmentId: new mongoose.Types.ObjectId() };
      const assignment = { showScoreAfterSubmit: false };

      expect(canViewerSeeScore({ id: "t1", role: "teacher" }, attempt, assignment)).toBe(true);
      expect(canViewerSeeScore({ id: "a1", role: "admin" }, attempt, assignment)).toBe(true);
    });

    it("supports populated attempt.assignmentId and attempt.assignment without explicit assignment arg", () => {
      expect(
        canViewerSeeScore(
          { role: "student" },
          { assignmentId: { showScoreAfterSubmit: false } }
        )
      ).toBe(false);

      expect(
        canViewerSeeScore(
          { role: "student" },
          { assignment: { showScoreAfterSubmit: false } }
        )
      ).toBe(false);

      expect(
        canViewerSeeScore(
          { role: "student" },
          { assignmentId: { showScoreAfterSubmit: true } }
        )
      ).toBe(true);

      expect(
        canViewerSeeScore({ role: "student" }, { assignmentId: null })
      ).toBe(true);

      expect(
        canViewerSeeScore({ role: "student" }, { showScore: false })
      ).toBe(false);

      expect(
        canViewerSeeScore({ role: "teacher" }, { showScore: false })
      ).toBe(true);
    });
  });

  describe("assertScoreVisible", () => {
    it("throws ForbiddenError(SCORE_HIDDEN) when attempt.showScore is false for student", () => {
      expect(() =>
        assertScoreVisible({ showScore: false }, { id: "s1", role: "student" })
      ).toThrowError(
        expect.objectContaining({ statusCode: 403, errorCode: "SCORE_HIDDEN" })
      );

      expect(() =>
        assertScoreVisible({ showScore: false }, { id: "t1", role: "teacher" })
      ).not.toThrow();
    });
    it("throws ForbiddenError with SCORE_HIDDEN when hidden from student viewer", () => {
      let caught: unknown;
      try {
        assertScoreVisible(
          { assignmentId: { showScoreAfterSubmit: false } },
          { id: "s1", role: "student" }
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ForbiddenError);
      expect((caught as ForbiddenError).statusCode).toBe(403);
      expect((caught as ForbiddenError).errorCode).toBe("SCORE_HIDDEN");
    });

    it("throws ForbiddenError(SCORE_HIDDEN) when explicit assignment has showScoreAfterSubmit=false", () => {
      expect(() =>
        assertScoreVisible(
          { assignmentId: new mongoose.Types.ObjectId() },
          { role: "student" },
          { showScoreAfterSubmit: false }
        )
      ).toThrow(ForbiddenError);
    });

    it("does not throw for teachers/admins or when score is visible", () => {
      expect(() =>
        assertScoreVisible(
          { assignmentId: { showScoreAfterSubmit: false } },
          { role: "teacher" }
        )
      ).not.toThrow();

      expect(() =>
        assertScoreVisible(
          { assignmentId: { showScoreAfterSubmit: false } },
          { role: "admin" }
        )
      ).not.toThrow();

      expect(() =>
        assertScoreVisible(
          { assignmentId: { showScoreAfterSubmit: true } },
          { role: "student" }
        )
      ).not.toThrow();

      expect(() =>
        assertScoreVisible({ assignmentId: null }, { role: "student" })
      ).not.toThrow();
    });
  });
});
