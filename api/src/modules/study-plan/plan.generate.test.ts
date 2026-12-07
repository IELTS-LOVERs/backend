import mongoose from "mongoose";
import { describe, expect, it } from "vitest";
import { generatePlan } from "./study-plan.generator.js";

describe("study-plan.generator (pure generatePlan)", () => {
  const fixedNow = new Date("2026-06-01T03:00:00.000Z"); // 2026-06-01 10:00 VN

  it("caps horizonWeeks at 12 and uses 'Nước rút' 1-week label when daysToExam < 7", () => {
    const longPlan = generatePlan({
      targetBand: 7.5,
      examDate: new Date("2026-12-25T00:00:00+07:00"),
      weeklyHours: 10,
      preferredDays: [1, 3, 5],
      focusSkills: [],
      now: fixedNow,
    });

    expect(longPlan.weeks.length).toBe(12);
    expect(longPlan.weeks[0].index).toBe(1);
    expect(longPlan.weeks[0].startDate).toBe("2026-06-01");
    expect(longPlan.weeks[0].endDate).toBe("2026-06-07");

    const sprintPlan = generatePlan({
      targetBand: 7.0,
      examDate: new Date("2026-06-05T00:00:00+07:00"),
      weeklyHours: 10,
      preferredDays: [1, 2, 3],
      focusSkills: [],
      now: fixedNow,
    });

    expect(sprintPlan.weeks).toHaveLength(1);
    expect(sprintPlan.weeks[0].label).toBe("Nước rút");
  });

  it("prioritizes rollingMockBand > visible PlacementResult > targetBand - 1, and NEVER uses hidden PlacementResult", () => {
    const placementId = new mongoose.Types.ObjectId();

    // Hidden PlacementResult must be ignored -> falls back to targetBand - 1
    const hiddenPlan = generatePlan({
      targetBand: 7.5,
      examDate: new Date("2026-07-15T00:00:00+07:00"),
      weeklyHours: 8,
      preferredDays: [1, 3],
      focusSkills: [],
      now: fixedNow,
      rollingMockBand: null,
      visiblePlacementResult: {
        id: placementId.toString(),
        visibleToStudent: false,
        estimatedBands: {
          listening: { band: 4.5, isEstimate: true },
          reading: { band: 5.0, isEstimate: true },
        },
        weakGroupTypes: ["matching_headings"],
      },
    });

    expect(hiddenPlan.baseline.placementResultId).toBeUndefined();
    expect(hiddenPlan.baseline.bands).toEqual({
      reading: 6.5,
      listening: 6.5,
      writing: 6.5,
      speaking: 6.5,
    });
    expect(
      hiddenPlan.weeks[0].items.some((i) =>
        i.reason.includes("Kế hoạch sẽ chính xác hơn sau bài kiểm tra đầu vào")
      )
    ).toBe(true);

    // Visible PlacementResult used when rollingMockBand is missing, overridden where rollingMockBand exists
    const mixedPlan = generatePlan({
      targetBand: 7.5,
      examDate: new Date("2026-07-15T00:00:00+07:00"),
      weeklyHours: 8,
      preferredDays: [1, 3],
      focusSkills: [],
      now: fixedNow,
      rollingMockBand: {
        reading: 7.0,
        listening: null,
        writing: null,
        speaking: null,
      },
      visiblePlacementResult: {
        id: placementId.toString(),
        visibleToStudent: true,
        estimatedBands: {
          listening: { band: 5.5, isEstimate: true },
          reading: { band: 5.0, isEstimate: true },
          writing: 6.0,
        },
      },
    });

    expect(mixedPlan.baseline.placementResultId).toBe(placementId.toString());
    expect(mixedPlan.baseline.bands).toEqual({
      reading: 7.0, // rollingMockBand wins over placement
      listening: 5.5, // placement used
      writing: 6.0, // placement used
      speaking: 6.5, // targetBand - 1 fallback
    });
  });

  it("applies focusSkills 1.3x multiplier and prioritizes weakGroupTypes by inverse accuracy", () => {
    const rExam1 = new mongoose.Types.ObjectId();
    const rExam2 = new mongoose.Types.ObjectId();
    const lExam1 = new mongoose.Types.ObjectId();

    const plan = generatePlan({
      targetBand: 7.5,
      examDate: new Date("2026-07-15T00:00:00+07:00"),
      weeklyHours: 10,
      preferredDays: [1, 3, 5],
      focusSkills: ["reading"],
      now: fixedNow,
      rollingMockBand: {
        reading: 6.0,
        listening: 6.0,
        writing: 6.0,
        speaking: 6.0,
      },
      groupTypeMatrix: [
        { skill: "reading", groupType: "matching_headings", accuracyPct: 42 },
        { skill: "reading", groupType: "true_false_not_given", accuracyPct: 78 },
        { skill: "listening", groupType: "map_labelling", accuracyPct: 35 },
      ],
      writingCriteriaAvg: { taOrTr: 5.5, cc: 6.5, lr: 6.0, gra: 6.0 },
      catalogExams: [
        {
          _id: rExam1,
          skills: ["reading"],
          groupTypes: ["matching_headings"],
          completed: false,
        },
        {
          _id: rExam2,
          skills: ["reading"],
          groupTypes: ["true_false_not_given"],
          completed: false,
        },
        {
          _id: lExam1,
          skills: ["listening"],
          groupTypes: ["map_labelling"],
          completed: false,
        },
      ],
    });

    const week1 = plan.weeks[0];
    expect(week1.items.length).toBeLessThanOrEqual(12);

    const readingItems = week1.items.filter(
      (i) => i.skill === "reading" && i.groupType !== "full_mock"
    );
    const listeningItems = week1.items.filter((i) => i.skill === "listening");

    const readingMin = readingItems.reduce(
      (s, i) => s + i.targetCount * i.minutesEach,
      0
    );
    const listeningMin = listeningItems.reduce(
      (s, i) => s + i.targetCount * i.minutesEach,
      0
    );
    expect(readingMin).toBeGreaterThan(listeningMin);

    const mhItem = readingItems.find((i) => i.groupType === "matching_headings");
    expect(mhItem).toBeDefined();
    expect(mhItem?.reason).toContain("42%");
    expect(mhItem?.suggestedExamIds.map(String)).toContain(rExam1.toString());

    const speakingItems = week1.items.filter((i) => i.skill === "speaking");
    if (speakingItems.length > 0) {
      expect(speakingItems.some((i) => i.part === 2)).toBe(true);
    }

    // Final 2 weeks must include full mock recommendation
    const lastWeek = plan.weeks[plan.weeks.length - 1];
    expect(
      lastWeek.items.some((i) =>
        i.reason.includes("Làm 1 đề Mock đầy đủ (nhờ giáo viên giao bài)")
      )
    ).toBe(true);
  });

  it("marks 'Đang cập nhật thêm đề' when catalog lacks enough uncompleted exams for an item", () => {
    const plan = generatePlan({
      targetBand: 7.0,
      examDate: new Date("2026-07-01T00:00:00+07:00"),
      weeklyHours: 10,
      preferredDays: [1, 2],
      focusSkills: [],
      now: fixedNow,
      catalogExams: [],
    });

    const normalItems = plan.weeks[0].items.filter(
      (i) => i.groupType !== "full_mock"
    );
    expect(normalItems.length).toBeGreaterThan(0);
    expect(
      normalItems.every((i) => i.reason.includes("Đang cập nhật thêm đề"))
    ).toBe(true);
  });
});
