import mongoose from "mongoose";
import { describe, expect, it } from "vitest";
import type { IAttempt } from "../attempts/attempt.model.js";
import {
  buildAssignmentOverview,
  buildAssignmentStudentProgress,
  formatAssignmentCsv,
  formatTeacherAssignmentSummary,
  type AssignmentProgressResult,
  type PopulatedAssignment,
} from "./assignment-report.js";

describe("assignment-report", () => {
  describe("formatTeacherAssignmentSummary", () => {
    const baseDoc = {
      _id: new mongoose.Types.ObjectId(),
      examId: { _id: new mongoose.Types.ObjectId(), title: "Mock 1", kind: "mock" as const },
      classId: null,
      status: "active" as const,
      maxAttempts: 1,
      shuffleQuestions: false,
      showScoreAfterSubmit: true,
    };

    it("extracts studentId and email label when populated studentId has _id and email without fullName", () => {
      const studentId = new mongoose.Types.ObjectId();
      const summary = formatTeacherAssignmentSummary({
        ...baseDoc,
        studentId: { _id: studentId, email: "only-email@test.com" },
      } as unknown as PopulatedAssignment);

      expect(summary.studentId).toBe(studentId.toString());
      expect(summary.targetLabel).toBe("only-email@test.com");
      expect(summary.stats.assigned).toBe(1);
    });

    it("falls back to — label while preserving studentId when populated studentId has only _id", () => {
      const studentId = new mongoose.Types.ObjectId();
      const summary = formatTeacherAssignmentSummary({
        ...baseDoc,
        studentId: { _id: studentId },
      } as unknown as PopulatedAssignment);

      expect(summary.studentId).toBe(studentId.toString());
      expect(summary.targetLabel).toBe("—");
      expect(summary.stats.assigned).toBe(1);
    });

    it("handles raw ObjectId and null studentId cleanly", () => {
      const rawId = new mongoose.Types.ObjectId();
      const rawSummary = formatTeacherAssignmentSummary({
        ...baseDoc,
        studentId: rawId,
      } as unknown as PopulatedAssignment);
      expect(rawSummary.studentId).toBe(rawId.toString());
      expect(rawSummary.targetLabel).toBe("—");

      const nullSummary = formatTeacherAssignmentSummary({
        ...baseDoc,
        studentId: null,
      } as unknown as PopulatedAssignment);
      expect(nullSummary.studentId).toBeNull();
      expect(nullSummary.targetLabel).toBe("—");
      expect(nullSummary.stats.assigned).toBe(0);
    });

    it("returns null studentId and 0 assigned for synthetic empty object or whitespace string studentId", () => {
      const emptyObjSummary = formatTeacherAssignmentSummary({
        ...baseDoc,
        studentId: {},
      } as unknown as PopulatedAssignment);
      expect(emptyObjSummary.studentId).toBeNull();
      expect(emptyObjSummary.targetLabel).toBe("—");
      expect(emptyObjSummary.stats.assigned).toBe(0);

      const blankStrSummary = formatTeacherAssignmentSummary({
        ...baseDoc,
        studentId: "   ",
      } as unknown as PopulatedAssignment);
      expect(blankStrSummary.studentId).toBeNull();
      expect(blankStrSummary.targetLabel).toBe("—");
      expect(blankStrSummary.stats.assigned).toBe(0);
    });
  });

  describe("buildAssignmentStudentProgress", () => {
    const assignmentId = new mongoose.Types.ObjectId();
    const s1 = new mongoose.Types.ObjectId().toString();
    const s2 = new mongoose.Types.ObjectId().toString();
    const s3 = new mongoose.Types.ObjectId().toString();

    it("marks unattempted students as not_started before deadline and expired after deadline", () => {
      const students = [
        { id: s1, fullName: "S1", email: "s1@test.com" },
        { id: s2, fullName: "S2", email: "s2@test.com" },
      ];

      const beforeDeadline = buildAssignmentStudentProgress(
        students,
        [],
        assignmentId,
        new Date(Date.now() + 60_000)
      );
      expect(beforeDeadline.every((s) => s.status === "not_started" && s.attemptId === null)).toBe(
        true
      );

      const afterDeadline = buildAssignmentStudentProgress(
        students,
        [],
        assignmentId,
        new Date(Date.now() - 60_000)
      );
      expect(afterDeadline.every((s) => s.status === "expired" && s.attemptId === null)).toBe(true);
    });

    it("prioritizes current assignmentId, then status priority (submitted > in_progress > expired), then latest timestamp", () => {
      const otherAssignId = new mongoose.Types.ObjectId();
      const preferredAttemptId = new mongoose.Types.ObjectId();
      const latestSubmittedId = new mongoose.Types.ObjectId();

      const attempts = [
        {
          _id: new mongoose.Types.ObjectId(),
          studentId: new mongoose.Types.ObjectId(s1),
          assignmentId: otherAssignId,
          status: "submitted",
          submittedAt: new Date("2026-10-10T00:00:00Z"),
        },
        {
          _id: preferredAttemptId,
          studentId: new mongoose.Types.ObjectId(s1),
          assignmentId,
          status: "in_progress",
          updatedAt: new Date("2026-10-09T00:00:00Z"),
        },
        {
          _id: new mongoose.Types.ObjectId(),
          studentId: new mongoose.Types.ObjectId(s2),
          assignmentId,
          status: "expired",
          submittedAt: new Date("2026-10-11T00:00:00Z"),
        },
        {
          _id: latestSubmittedId,
          studentId: new mongoose.Types.ObjectId(s2),
          assignmentId,
          status: "submitted",
          submittedAt: new Date("2026-10-12T00:00:00Z"),
        },
        {
          _id: new mongoose.Types.ObjectId(),
          studentId: new mongoose.Types.ObjectId(s3),
          assignmentId,
          status: "submitted",
          submittedAt: new Date("2026-10-08T00:00:00Z"),
          scores: { overallBand: 6.0 },
        },
      ] as unknown as IAttempt[];

      const progress = buildAssignmentStudentProgress(
        [
          { id: s1, fullName: "S1", email: "s1@test.com" },
          { id: s2, fullName: "S2", email: "s2@test.com" },
          { id: s3, fullName: "S3", email: "s3@test.com" },
        ],
        attempts,
        assignmentId,
        null
      );

      expect(progress[0].attemptId).toBe(preferredAttemptId.toString());
      expect(progress[0].status).toBe("in_progress");
      expect(progress[1].attemptId).toBe(latestSubmittedId.toString());
      expect(progress[1].status).toBe("submitted");
      expect(progress[2].scores?.overallBand).toBe(6.0);
    });
  });

  describe("buildAssignmentOverview", () => {
    it("counts expired with attemptId as submitted and rounds averageBand to 1 decimal", () => {
      const overview = buildAssignmentOverview([
        {
          student: { id: "1", fullName: "A", email: "a@t.com" },
          attemptId: "att1",
          status: "submitted",
          scores: { overallBand: 7.5 },
        },
        {
          student: { id: "2", fullName: "B", email: "b@t.com" },
          attemptId: "att2",
          status: "expired",
          scores: { overallBand: 6.5 },
        },
        {
          student: { id: "3", fullName: "C", email: "c@t.com" },
          attemptId: null,
          status: "expired",
        },
        {
          student: { id: "4", fullName: "D", email: "d@t.com" },
          attemptId: "att4",
          status: "in_progress",
        },
        {
          student: { id: "5", fullName: "E", email: "e@t.com" },
          attemptId: null,
          status: "not_started",
        },
      ]);

      expect(overview).toEqual({
        totalStudents: 5,
        submittedCount: 2,
        inProgressCount: 1,
        notStartedCount: 1,
        averageBand: 7,
        submittedOnTimeCount: 1,
        submittedLateCount: 1,
        expiredNotSubmittedCount: 1,
      });
      expect(overview.submittedOnTimeCount + overview.submittedLateCount + overview.inProgressCount
        + overview.notStartedCount + overview.expiredNotSubmittedCount).toBe(overview.totalStudents);
    });

    it("returns null averageBand when no valid bands exist", () => {
      const overview = buildAssignmentOverview([
        {
          student: { id: "1", fullName: "A", email: "a@t.com" },
          attemptId: null,
          status: "not_started",
        },
      ]);

      expect(overview.averageBand).toBeNull();
    });
  });

  describe("formatAssignmentCsv", () => {
    it("formats CSV headers, empty scores, ISO dates, suspicious flags, and formula escaping", () => {
      const progress: AssignmentProgressResult = {
        assignment: {
          id: "a1",
          examId: "e1",
          examTitle: "Mock",
          examSkills: ["listening", "reading"],
          deadline: null,
          maxAttempts: 1,
          status: "active",
          class: null,
        },
        overview: {
          totalStudents: 2,
          submittedCount: 1,
          inProgressCount: 0,
          notStartedCount: 1,
          averageBand: 7.5,
        },
        students: [
          {
            student: { id: "s1", fullName: "=SUM(A1)", email: "s1@test.com" },
            attemptId: "att1",
            status: "submitted",
            scores: { listeningBand: 8, readingBand: 7, overallBand: 7.5 },
            submittedAt: new Date("2026-10-01T12:00:00.000Z"),
            suspicious: true,
          },
          {
            student: { id: "s2", fullName: "Normal Student", email: "s2@test.com" },
            attemptId: null,
            status: "not_started",
          },
        ],
      };

      const csv = formatAssignmentCsv(progress);
      const lines = csv.split("\n");

      expect(lines[0]).toBe(
        "Student,Email,Status,Listening,Reading,Writing,Overall,SubmittedAt,Suspicious"
      );
      expect(lines[1]).toContain("'=SUM(A1)");
      expect(lines[1]).toContain("8,7,,7.5,2026-10-01T12:00:00.000Z,yes");
      expect(lines[2]).toBe("Normal Student,s2@test.com,not_started,,,,,,no");
    });
  });
});
