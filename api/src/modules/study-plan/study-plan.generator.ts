import mongoose, { type Types } from "mongoose";
import { WRITING_TASK1_TYPES, WRITING_TASK2_TYPES } from "../exams/exam.validation.js";
import type { IPlacementEstimatedBands, IPlacementGroupTypeStat } from "../placement/placement-result.model.js";
import { addDays, toVnDateKey, vnDayStartUtc } from "../practice/vn-date.util.js";
import type { SkillType } from "../questions/question.model.js";

const SKILLS: readonly SkillType[] = ["reading", "listening", "writing", "speaking"];

const BASE_WEIGHTS: Record<SkillType, number> = {
  reading: 0.3,
  listening: 0.3,
  writing: 0.25,
  speaking: 0.15,
};

const MINUTES_PER_ITEM = {
  reading: 20,
  listening: 12,
  writingTask1: 25,
  writingTask2: 45,
  speaking: 15,
} as const;

const GROUP_TYPE_LABELS: Record<string, string> = {
  multiple_choice_single: "Trắc nghiệm 1 đáp án",
  multiple_choice_multiple: "Trắc nghiệm nhiều đáp án",
  true_false_not_given: "True / False / Not Given",
  yes_no_not_given: "Yes / No / Not Given",
  matching_headings: "Matching Headings",
  matching_information: "Matching Information",
  matching_features: "Matching Features",
  matching_sentence_endings: "Matching Sentence Endings",
  sentence_completion: "Sentence Completion",
  note_completion: "Note Completion",
  table_completion: "Table Completion",
  summary_completion: "Summary Completion",
  summary_completion_options: "Summary Completion (Options)",
  form_completion: "Form Completion",
  flow_chart_completion: "Flow Chart Completion",
  map_labelling: "Map Labelling",
  diagram_labelling: "Diagram Labelling",
  short_answer: "Short Answer",
};

const DEFAULT_GROUP_TYPES: Record<"reading" | "listening", string[]> = {
  reading: ["true_false_not_given", "matching_headings", "summary_completion"],
  listening: ["form_completion", "multiple_choice_single", "map_labelling"],
};

const WRITING_CRITERIA_LABELS: Record<"taOrTr" | "cc" | "lr" | "gra", string> = {
  taOrTr: "Task Achievement / Response",
  cc: "Coherence & Cohesion",
  lr: "Lexical Resource",
  gra: "Grammatical Range & Accuracy",
};

export interface PlanCatalogExam {
  _id: string | Types.ObjectId;
  skills: SkillType[];
  parts?: number[];
  groupTypes?: string[];
  writingTaskTypes?: string[];
  completed?: boolean;
}

export interface GeneratePlanInput {
  targetBand: number;
  examDate: Date;
  weeklyHours: number;
  preferredDays: number[];
  focusSkills?: SkillType[];
  now?: Date;
  rollingMockBand?: Partial<Record<SkillType, number | null>> | null;
  visiblePlacementResult?: {
    id?: string;
    _id?: string | Types.ObjectId;
    visibleToStudent?: boolean;
    estimatedBands?: IPlacementEstimatedBands;
    groupTypeStats?: IPlacementGroupTypeStat[];
    weakGroupTypes?: string[];
  } | null;
  groupTypeMatrix?: ReadonlyArray<{
    skill: "listening" | "reading";
    groupType: string;
    accuracyPct: number;
  }>;
  writingCriteriaAvg?: {
    taOrTr: number | null;
    cc: number | null;
    lr: number | null;
    gra: number | null;
  } | null;
  catalogExams?: ReadonlyArray<PlanCatalogExam>;
}

export interface GeneratedPlanItem {
  _id: Types.ObjectId;
  skill: SkillType;
  groupType?: string;
  writingTaskType?: string;
  part?: number;
  targetCount: number;
  minutesEach: number;
  reason: string;
  suggestedExamIds: Types.ObjectId[];
}

export interface GeneratedPlanWeek {
  index: number;
  startDate: string;
  endDate: string;
  label: string;
  items: GeneratedPlanItem[];
}

export interface GeneratedPlanOutput {
  baseline: {
    placementResultId?: string;
    bands: Partial<Record<SkillType, number>>;
    generatedAt: Date;
  };
  weeks: GeneratedPlanWeek[];
  algorithmVersion: "plan.v1";
}

function toObjectId(id: string | Types.ObjectId): Types.ObjectId {
  return typeof id === "string" ? new mongoose.Types.ObjectId(id) : id;
}

function getPlacementBand(
  estimated: IPlacementEstimatedBands | undefined,
  skill: SkillType
): number | undefined {
  if (!estimated) return undefined;
  if (skill === "listening") return estimated.listening?.band;
  if (skill === "reading") return estimated.reading?.band;
  if (skill === "writing") return estimated.writing;
  return estimated.speaking;
}

function formatGroupTypeLabel(groupType: string): string {
  return GROUP_TYPE_LABELS[groupType] ?? groupType.replace(/_/g, " ");
}

function pickWeakestWritingCriterion(
  avg: GeneratePlanInput["writingCriteriaAvg"]
): { key: "taOrTr" | "cc" | "lr" | "gra"; label: string; score: number } | null {
  if (!avg) return null;
  const entries = (["taOrTr", "cc", "lr", "gra"] as const)
    .map((key) => ({ key, score: avg[key] }))
    .filter((e): e is { key: "taOrTr" | "cc" | "lr" | "gra"; score: number } => typeof e.score === "number");
  if (entries.length === 0) return null;
  entries.sort((a, b) => a.score - b.score);
  const weakest = entries[0];
  return {
    key: weakest.key,
    label: WRITING_CRITERIA_LABELS[weakest.key],
    score: weakest.score,
  };
}

function pickSuggestedExams(
  exams: ReadonlyArray<PlanCatalogExam>,
  targetCount: number,
  predicate: (exam: PlanCatalogExam) => boolean,
  fallbackPredicate: (exam: PlanCatalogExam) => boolean,
  weekOffset: number
): Types.ObjectId[] {
  const uncompleted = exams.filter((e) => !e.completed);
  const exactMatches = uncompleted.filter(predicate);
  const pool =
    exactMatches.length >= targetCount
      ? exactMatches
      : [
          ...exactMatches,
          ...uncompleted.filter(
            (e) =>
              fallbackPredicate(e) &&
              !exactMatches.some((m) => String(m._id) === String(e._id))
          ),
        ];

  if (pool.length === 0) return [];
  const start = (weekOffset * targetCount) % pool.length;
  const selected: Types.ObjectId[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < Math.min(targetCount, pool.length); i += 1) {
    const candidate = pool[(start + i) % pool.length];
    const idStr = String(candidate._id);
    if (!seen.has(idStr)) {
      seen.add(idStr);
      selected.push(toObjectId(candidate._id));
    }
  }
  return selected;
}

export function generatePlan(input: GeneratePlanInput): GeneratedPlanOutput {
  const now = input.now ?? new Date();
  const todayKey = toVnDateKey(now);
  const examDateKey = toVnDateKey(input.examDate);
  const daysToExam = Math.round(
    (+vnDayStartUtc(examDateKey) - +vnDayStartUtc(todayKey)) / 86_400_000
  );
  const horizonWeeks = Math.min(12, Math.max(1, Math.ceil(Math.max(1, daysToExam) / 7)));
  const isSprint = daysToExam < 7;

  const usablePlacement =
    input.visiblePlacementResult &&
    input.visiblePlacementResult.visibleToStudent !== false
      ? input.visiblePlacementResult
      : null;

  const placementIdRaw = usablePlacement?.id ?? usablePlacement?._id;
  const placementResultId = placementIdRaw ? String(placementIdRaw) : undefined;

  const fallbackBand = Math.max(0, Math.round((input.targetBand - 1) * 2) / 2);
  const bands: Partial<Record<SkillType, number>> = {};
  let usedFallbackAssumption = false;

  for (const skill of SKILLS) {
    const mockBand = input.rollingMockBand?.[skill];
    if (typeof mockBand === "number" && Number.isFinite(mockBand)) {
      bands[skill] = mockBand;
      continue;
    }
    const placementBand = getPlacementBand(usablePlacement?.estimatedBands, skill);
    if (typeof placementBand === "number" && Number.isFinite(placementBand)) {
      bands[skill] = placementBand;
      continue;
    }
    bands[skill] = fallbackBand;
    usedFallbackAssumption = true;
  }

  const focusSet = new Set<SkillType>(input.focusSkills ?? []);
  const rawWeights: Record<SkillType, number> = {
    reading: 0,
    listening: 0,
    writing: 0,
    speaking: 0,
  };
  let weightSum = 0;

  for (const skill of SKILLS) {
    const current = bands[skill] ?? fallbackBand;
    const gap = Math.max(0, input.targetBand - current);
    let w = BASE_WEIGHTS[skill] * (1 + gap);
    if (focusSet.has(skill)) {
      w *= 1.3;
    }
    rawWeights[skill] = w;
    weightSum += w;
  }

  const rawBudget = input.weeklyHours * 60 - 10 * input.preferredDays.length;
  const budgetMin = Math.max(30, rawBudget);

  const skillMinutes: Record<SkillType, number> = {
    reading: (budgetMin * rawWeights.reading) / weightSum,
    listening: (budgetMin * rawWeights.listening) / weightSum,
    writing: (budgetMin * rawWeights.writing) / weightSum,
    speaking: (budgetMin * rawWeights.speaking) / weightSum,
  };

  // Build weak groupType lists for Reading and Listening
  const buildWeakList = (skill: "reading" | "listening") => {
    const map = new Map<string, number>();
    for (const row of input.groupTypeMatrix ?? []) {
      if (row.skill === skill) {
        map.set(row.groupType, row.accuracyPct);
      }
    }
    for (const stat of usablePlacement?.groupTypeStats ?? []) {
      if (stat.skill === skill && !map.has(stat.groupType)) {
        map.set(stat.groupType, stat.accuracyPct);
      }
    }
    if (map.size === 0) {
      return DEFAULT_GROUP_TYPES[skill].map((groupType) => ({
        groupType,
        accuracyPct: null as number | null,
      }));
    }
    return [...map.entries()]
      .map(([groupType, accuracyPct]) => ({ groupType, accuracyPct }))
      .sort((a, b) => a.accuracyPct - b.accuracyPct || a.groupType.localeCompare(b.groupType));
  };

  const weakReading = buildWeakList("reading");
  const weakListening = buildWeakList("listening");
  const weakestCriterion = pickWeakestWritingCriterion(input.writingCriteriaAvg);
  const catalogExams = input.catalogExams ?? [];
  const accuracyNote = usedFallbackAssumption
    ? " Kế hoạch sẽ chính xác hơn sau bài kiểm tra đầu vào."
    : "";

  const weeks: GeneratedPlanWeek[] = [];

  for (let w = 0; w < horizonWeeks; w += 1) {
    const startDate = addDays(todayKey, w * 7);
    const endDate = addDays(startDate, 6);
    const label = isSprint ? "Nước rút" : `Tuần ${w + 1}`;
    const items: GeneratedPlanItem[] = [];

    // 1. Reading & Listening items distributed inversely by accuracy
    const allocateObjectiveSkill = (
      skill: "reading" | "listening",
      weakList: Array<{ groupType: string; accuracyPct: number | null }>
    ) => {
      const minutesEach =
        skill === "reading" ? MINUTES_PER_ITEM.reading : MINUTES_PER_ITEM.listening;
      const totalTarget = Math.max(
        focusSet.has(skill) ? 1 : 0,
        Math.round(skillMinutes[skill] / minutesEach)
      );
      if (totalTarget <= 0) return;

      const selectedGroups = weakList.slice(0, Math.min(3, totalTarget));
      const invWeights = selectedGroups.map((g) =>
        g.accuracyPct === null ? 1 : 1 / Math.max(g.accuracyPct, 5)
      );
      const invSum = invWeights.reduce((s, v) => s + v, 0);

      let remaining = totalTarget;
      selectedGroups.forEach((g, idx) => {
        const count =
          idx === selectedGroups.length - 1
            ? remaining
            : Math.max(1, Math.min(remaining, Math.round((totalTarget * invWeights[idx]) / invSum)));
        remaining -= count;
        if (count <= 0) return;

        const suggestedExamIds = pickSuggestedExams(
          catalogExams,
          count,
          (e) =>
            e.skills.includes(skill) &&
            Boolean(e.groupTypes?.includes(g.groupType)),
          (e) => e.skills.includes(skill),
          w + idx
        );

        const baseReason =
          g.accuracyPct !== null
            ? `Độ chính xác ${formatGroupTypeLabel(g.groupType)} ${g.accuracyPct}% (mục tiêu ≥ 70%)`
            : `Luyện dạng ${formatGroupTypeLabel(g.groupType)}`;
        const missingNote =
          suggestedExamIds.length < count ? " (Đang cập nhật thêm đề)" : "";

        items.push({
          _id: new mongoose.Types.ObjectId(),
          skill,
          groupType: g.groupType,
          targetCount: count,
          minutesEach,
          reason: `${baseReason}${accuracyNote}${missingNote}`.trim(),
          suggestedExamIds,
        });
      });
    };

    allocateObjectiveSkill("reading", weakReading);
    allocateObjectiveSkill("listening", weakListening);

    // 2. Writing items (rotate 5 Task 1 + 3 Task 2; highlight weakest criterion if available)
    const writingMin = skillMinutes.writing;
    const avgWritingMin =
      (MINUTES_PER_ITEM.writingTask1 + MINUTES_PER_ITEM.writingTask2) / 2;
    const writingTotal = Math.max(
      focusSet.has("writing") ? 1 : 0,
      Math.round(writingMin / avgWritingMin)
    );
    if (writingTotal > 0) {
      const task1Count = Math.max(1, Math.floor(writingTotal / 2));
      const task2Count = Math.max(0, writingTotal - task1Count);

      const t1Type = WRITING_TASK1_TYPES[w % WRITING_TASK1_TYPES.length];
      const t1Suggested = pickSuggestedExams(
        catalogExams,
        task1Count,
        (e) =>
          e.skills.includes("writing") &&
          Boolean(e.writingTaskTypes?.includes(t1Type)),
        (e) =>
          e.skills.includes("writing") &&
          Boolean(e.groupTypes?.includes("writing_task_1")),
        w
      );
      const t1Base = weakestCriterion
        ? `Writing Task 1 (${t1Type}) — cải thiện ${weakestCriterion.label} (${weakestCriterion.score}/9)`
        : `Luyện Writing Task 1 dạng ${t1Type}`;
      items.push({
        _id: new mongoose.Types.ObjectId(),
        skill: "writing",
        groupType: "writing_task_1",
        writingTaskType: t1Type,
        targetCount: task1Count,
        minutesEach: MINUTES_PER_ITEM.writingTask1,
        reason: `${t1Base}${accuracyNote}${t1Suggested.length < task1Count ? " (Đang cập nhật thêm đề)" : ""}`,
        suggestedExamIds: t1Suggested,
      });

      if (task2Count > 0) {
        const t2Type = WRITING_TASK2_TYPES[w % WRITING_TASK2_TYPES.length];
        const t2Suggested = pickSuggestedExams(
          catalogExams,
          task2Count,
          (e) =>
            e.skills.includes("writing") &&
            Boolean(e.writingTaskTypes?.includes(t2Type)),
          (e) =>
            e.skills.includes("writing") &&
            Boolean(e.groupTypes?.includes("writing_task_2")),
          w + 1
        );
        const t2Base = weakestCriterion
          ? `Writing Task 2 (${t2Type}) — cải thiện ${weakestCriterion.label} (${weakestCriterion.score}/9)`
          : `Luyện Writing Task 2 dạng ${t2Type}`;
        items.push({
          _id: new mongoose.Types.ObjectId(),
          skill: "writing",
          groupType: "writing_task_2",
          writingTaskType: t2Type,
          targetCount: task2Count,
          minutesEach: MINUTES_PER_ITEM.writingTask2,
          reason: `${t2Base}${accuracyNote}${t2Suggested.length < task2Count ? " (Đang cập nhật thêm đề)" : ""}`,
          suggestedExamIds: t2Suggested,
        });
      }
    }

    // 3. Speaking items (prioritize Part 2)
    const speakingTotal = Math.max(
      focusSet.has("speaking") ? 1 : 0,
      Math.round(skillMinutes.speaking / MINUTES_PER_ITEM.speaking)
    );
    if (speakingTotal > 0) {
      const part2Count = Math.max(1, Math.ceil(speakingTotal * 0.6));
      const otherPartCount = Math.max(0, speakingTotal - part2Count);

      const p2Suggested = pickSuggestedExams(
        catalogExams,
        part2Count,
        (e) => e.skills.includes("speaking") && Boolean(e.parts?.includes(2)),
        (e) => e.skills.includes("speaking"),
        w
      );
      items.push({
        _id: new mongoose.Types.ObjectId(),
        skill: "speaking",
        groupType: "speaking_part_2",
        part: 2,
        targetCount: part2Count,
        minutesEach: MINUTES_PER_ITEM.speaking,
        reason: `Ưu tiên Speaking Part 2 (Cue Card)${accuracyNote}${p2Suggested.length < part2Count ? " (Đang cập nhật thêm đề)" : ""}`,
        suggestedExamIds: p2Suggested,
      });

      if (otherPartCount > 0) {
        const altPart = w % 2 === 0 ? 1 : 3;
        const altSuggested = pickSuggestedExams(
          catalogExams,
          otherPartCount,
          (e) => e.skills.includes("speaking") && Boolean(e.parts?.includes(altPart)),
          (e) => e.skills.includes("speaking"),
          w + 1
        );
        items.push({
          _id: new mongoose.Types.ObjectId(),
          skill: "speaking",
          groupType: `speaking_part_${altPart}`,
          part: altPart,
          targetCount: otherPartCount,
          minutesEach: MINUTES_PER_ITEM.speaking,
          reason: `Luyện phản xạ Speaking Part ${altPart}${accuracyNote}${altSuggested.length < otherPartCount ? " (Đang cập nhật thêm đề)" : ""}`,
          suggestedExamIds: altSuggested,
        });
      }
    }

    // Ensure at least 1 item if rounding yielded empty
    if (items.length === 0) {
      const fallbackSkill = input.focusSkills?.[0] ?? "reading";
      const suggested = pickSuggestedExams(
        catalogExams,
        1,
        (e) => e.skills.includes(fallbackSkill),
        (e) => e.skills.includes(fallbackSkill),
        w
      );
      items.push({
        _id: new mongoose.Types.ObjectId(),
        skill: fallbackSkill,
        targetCount: 1,
        minutesEach: 20,
        reason: `Luyện tập trọng tâm ${fallbackSkill}${accuracyNote}${suggested.length < 1 ? " (Đang cập nhật thêm đề)" : ""}`,
        suggestedExamIds: suggested,
      });
    }

    // Final 2 weeks before examDate: add full mock recommendation
    const isFinalTwoWeeks = w >= Math.max(0, horizonWeeks - 2);
    if (isFinalTwoWeeks) {
      if (items.length >= 12) {
        items.length = 11;
      }
      items.push({
        _id: new mongoose.Types.ObjectId(),
        skill: "reading",
        groupType: "full_mock",
        targetCount: 1,
        minutesEach: 165,
        reason: "Làm 1 đề Mock đầy đủ (nhờ giáo viên giao bài)",
        suggestedExamIds: [],
      });
    }

    weeks.push({
      index: w + 1,
      startDate,
      endDate,
      label,
      items: items.slice(0, 12),
    });
  }

  return {
    baseline: {
      ...(placementResultId ? { placementResultId } : {}),
      bands,
      generatedAt: now,
    },
    weeks: weeks.slice(0, 12),
    algorithmVersion: "plan.v1",
  };
}
