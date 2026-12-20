import mongoose, { type Types } from "mongoose";
import { BadRequestError, ForbiddenError, NotFoundError } from "../../common/errors/AppError.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { canStaffViewStudent } from "../../common/utils/student-access.js";
import { getStudentIntelligence } from "../analytics/student-intelligence.js";
import { AttemptModel, OUTCOME_EXCLUDED_REVIEW_STATUSES } from "../attempts/attempt.model.js";
import { resolveHiddenAssignmentIdsForStudent } from "../attempts/attempt-visibility.util.js";
import { ExamModel } from "../exams/exam.model.js";
import { PlacementResultModel } from "../placement/placement-result.model.js";
import { addDays, toVnDateKey, vnDayEndUtc, vnDayStartUtc } from "../practice/vn-date.util.js";
import type { SkillType } from "../questions/question.model.js";
import { UserModel, type TeacherMode } from "../users/user.model.js";
import { PracticePlanModel, type IPracticePlan, type IPracticePlanItem } from "./practice-plan.model.js";
import { generatePlan, type PlanCatalogExam } from "./study-plan.generator.js";
import type { CreateStudyPlanBody } from "./study-plan.validation.js";

export interface StudyPlanItemProgressDto {
  itemId: string;
  weekIndex: number;
  completedCount: number;
  targetCount: number;
}

export interface StudyPlanDto {
  id: string;
  userId: string;
  status: "active" | "archived";
  inputs: {
    targetBand: number;
    examDate: Date;
    weeklyHours: number;
    preferredDays: number[];
    focusSkills: SkillType[];
  };
  baseline: {
    placementResultId: string | null;
    bands: Partial<Record<SkillType, number>>;
    generatedAt: Date;
  };
  weeks: Array<{
    index: number;
    startDate: string;
    endDate: string;
    label: string;
    items: Array<{
      id: string;
      skill: SkillType;
      groupType?: string;
      writingTaskType?: string;
      part?: number;
      targetCount: number;
      minutesEach: number;
      reason: string;
      suggestedExamIds: string[];
      completedCountSnapshot?: number;
    }>;
  }>;
  algorithmVersion: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface CurrentStudyPlanResponse {
  plan: StudyPlanDto | null;
  currentWeekIndex: number | null;
  isExpiredCycle: boolean;
  progress: StudyPlanItemProgressDto[];
}

function serializePlan(doc: Pick<
  IPracticePlan,
  "_id" | "userId" | "status" | "inputs" | "baseline" | "weeks" | "algorithmVersion" | "createdAt" | "updatedAt"
>): StudyPlanDto {
  return {
    id: doc._id.toString(),
    userId: doc.userId.toString(),
    status: doc.status,
    inputs: {
      targetBand: doc.inputs.targetBand,
      examDate: doc.inputs.examDate,
      weeklyHours: doc.inputs.weeklyHours,
      preferredDays: doc.inputs.preferredDays ?? [],
      focusSkills: doc.inputs.focusSkills ?? [],
    },
    baseline: {
      placementResultId: doc.baseline?.placementResultId
        ? doc.baseline.placementResultId.toString()
        : null,
      bands: doc.baseline?.bands ?? {},
      generatedAt: doc.baseline?.generatedAt ?? doc.createdAt,
    },
    weeks: (doc.weeks ?? []).map((w) => ({
      index: w.index,
      startDate: w.startDate,
      endDate: w.endDate,
      label: w.label,
      items: (w.items ?? []).map((item) => ({
        id: item._id.toString(),
        skill: item.skill,
        ...(item.groupType !== undefined ? { groupType: item.groupType } : {}),
        ...(item.writingTaskType !== undefined ? { writingTaskType: item.writingTaskType } : {}),
        ...(item.part !== undefined ? { part: item.part } : {}),
        targetCount: item.targetCount,
        minutesEach: item.minutesEach,
        reason: item.reason,
        suggestedExamIds: (item.suggestedExamIds ?? []).map((id) => id.toString()),
        ...(item.completedCountSnapshot !== undefined
          ? { completedCountSnapshot: item.completedCountSnapshot }
          : {}),
      })),
    })),
    algorithmVersion: doc.algorithmVersion,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

async function loadCatalogForStudent(studentObjId: Types.ObjectId): Promise<PlanCatalogExam[]> {
  const [exams, completedExamIds] = await Promise.all([
    ExamModel.find({
      kind: "practice",
      status: "published",
      purpose: { $ne: "placement" },
    })
      .select("_id curriculum sections.skill sections.part sections.questionGroups.groupType sections.questionGroups.config.writingTaskType")
      .sort({
        "curriculum.collectionName": 1,
        "curriculum.testNumber": 1,
        "curriculum.orderIndex": 1,
        "curriculum.part": 1,
        createdAt: 1,
      })
      .lean(),
    AttemptModel.distinct("examId", {
      studentId: studentObjId,
      examKind: "practice",
      status: { $in: ["submitted", "expired"] },
    }),
  ]);

  const completedSet = new Set(completedExamIds.map((id) => String(id)));

  return exams.map((exam) => {
    const skills = new Set<SkillType>();
    const parts = new Set<number>();
    const groupTypes = new Set<string>();
    const writingTaskTypes = new Set<string>();

    for (const sec of exam.sections ?? []) {
      skills.add(sec.skill as SkillType);
      if (typeof sec.part === "number") parts.add(sec.part);
      for (const grp of sec.questionGroups ?? []) {
        if (grp.groupType) groupTypes.add(grp.groupType);
        const wt = (grp.config as { writingTaskType?: unknown } | undefined)?.writingTaskType;
        if (typeof wt === "string" && wt) writingTaskTypes.add(wt);
      }
    }

    return {
      _id: exam._id,
      skills: [...skills],
      parts: [...parts],
      groupTypes: [...groupTypes],
      writingTaskTypes: [...writingTaskTypes],
      completed: completedSet.has(exam._id.toString()),
    };
  });
}

async function buildAndPersistPlan(
  userId: string,
  inputs: {
    targetBand: number;
    examDate: Date;
    weeklyHours: number;
    preferredDays: number[];
    focusSkills: SkillType[];
  }
): Promise<StudyPlanDto> {
  const userObjId = new mongoose.Types.ObjectId(userId);
  const hiddenAssignmentIds = await resolveHiddenAssignmentIdsForStudent(userId);

  const [intelligence, visiblePlacement, catalogExams] = await Promise.all([
    getStudentIntelligence(userId, hiddenAssignmentIds, inputs.targetBand, inputs.examDate, {
      excludeHiddenPlacement: true,
    }),
    PlacementResultModel.findOne({
      userId: userObjId,
      visibleToStudent: { $ne: false },
    })
      .sort({ createdAt: -1 })
      .lean(),
    loadCatalogForStudent(userObjId),
  ]);

  const generated = generatePlan({
    targetBand: inputs.targetBand,
    examDate: inputs.examDate,
    weeklyHours: inputs.weeklyHours,
    preferredDays: inputs.preferredDays,
    focusSkills: inputs.focusSkills,
    rollingMockBand: intelligence.rollingMockBand,
    visiblePlacementResult: visiblePlacement
      ? {
          id: visiblePlacement._id.toString(),
          visibleToStudent: visiblePlacement.visibleToStudent,
          estimatedBands: visiblePlacement.estimatedBands,
          groupTypeStats: visiblePlacement.groupTypeStats,
          weakGroupTypes: visiblePlacement.weakGroupTypes,
        }
      : null,
    groupTypeMatrix: intelligence.groupTypeMatrix,
    writingCriteriaAvg: intelligence.writingCriteriaAvg,
    catalogExams,
  });

  await PracticePlanModel.updateMany(
    { userId: userObjId, status: "active" },
    { $set: { status: "archived" } }
  );

  const created = await PracticePlanModel.create({
    userId: userObjId,
    status: "active",
    inputs,
    baseline: {
      ...(generated.baseline.placementResultId
        ? { placementResultId: new mongoose.Types.ObjectId(generated.baseline.placementResultId) }
        : {}),
      bands: generated.baseline.bands,
      generatedAt: generated.baseline.generatedAt,
    },
    weeks: generated.weeks,
    algorithmVersion: generated.algorithmVersion,
  });

  await UserModel.updateOne(
    { _id: userObjId },
    {
      $set: {
        targetBand: inputs.targetBand,
        examDate: inputs.examDate,
        studyPreferences: {
          weeklyHours: inputs.weeklyHours,
          preferredDays: inputs.preferredDays,
          focusSkills: inputs.focusSkills,
        },
      },
    }
  );
  invalidateAuthUserCache(userId);

  return serializePlan(created);
}

export async function createStudyPlan(
  userId: string,
  body: CreateStudyPlanBody
): Promise<{ plan: StudyPlanDto }> {
  const todayKey = toVnDateKey(new Date());
  const minExamDateKey = addDays(todayKey, 7);
  if (body.examDate < minExamDateKey) {
    throw new BadRequestError(
      "PLAN_INPUT_INVALID",
      "Ngày dự kiến thi phải cách hôm nay ít nhất 7 ngày."
    );
  }

  const examDate = new Date(`${body.examDate}T00:00:00.000Z`);
  const plan = await buildAndPersistPlan(userId, {
    targetBand: body.targetBand,
    examDate,
    weeklyHours: body.weeklyHours,
    preferredDays: body.preferredDays,
    focusSkills: body.focusSkills ?? [],
  });

  return { plan };
}

export async function regenerateCurrentStudyPlan(
  userId: string
): Promise<{ plan: StudyPlanDto }> {
  const userObjId = new mongoose.Types.ObjectId(userId);
  const activePlan = await PracticePlanModel.findOne({
    userId: userObjId,
    status: "active",
  }).lean();

  if (!activePlan) {
    throw new NotFoundError("Bạn chưa có kế hoạch học tập đang hoạt động.");
  }

  const user = await UserModel.findById(userObjId)
    .select("targetBand examDate studyPreferences")
    .lean();

  const inputs = {
    targetBand: Math.min(9, Math.max(4, user?.targetBand ?? activePlan.inputs.targetBand)),
    examDate: user?.examDate ?? activePlan.inputs.examDate,
    weeklyHours:
      user?.studyPreferences?.weeklyHours ?? activePlan.inputs.weeklyHours,
    preferredDays:
      user?.studyPreferences?.preferredDays?.length
        ? user.studyPreferences.preferredDays
        : activePlan.inputs.preferredDays,
    focusSkills:
      user?.studyPreferences?.focusSkills ?? activePlan.inputs.focusSkills ?? [],
  };

  const plan = await buildAndPersistPlan(userId, inputs);
  return { plan };
}

function doesAttemptMatchItem(
  attempt: {
    examId: Types.ObjectId;
    skills?: string[];
    resultDetails?: Array<{ skill?: string; groupType?: string }>;
  },
  item: IPracticePlanItem,
  examMetaMap: Map<string, { writingTaskTypes: Set<string>; partsBySkill: Map<string, Set<number>> }>
): boolean {
  const examIdStr = attempt.examId.toString();
  if (item.suggestedExamIds.some((id) => id.toString() === examIdStr)) {
    return true;
  }

  if (item.groupType === "full_mock") {
    return false;
  }

  const skills = attempt.skills ?? [];
  if (!skills.includes(item.skill)) {
    return false;
  }

  if (item.writingTaskType) {
    const meta = examMetaMap.get(examIdStr);
    if (meta?.writingTaskTypes.has(item.writingTaskType)) {
      return true;
    }
    if (
      item.groupType &&
      (attempt.resultDetails ?? []).some(
        (d) => d.skill === item.skill && d.groupType === item.groupType
      )
    ) {
      return true;
    }
    return false;
  }

  if (item.groupType) {
    return (attempt.resultDetails ?? []).some(
      (d) => d.skill === item.skill && d.groupType === item.groupType
    );
  }

  if (item.part !== undefined) {
    const meta = examMetaMap.get(examIdStr);
    return Boolean(meta?.partsBySkill.get(item.skill)?.has(item.part));
  }

  return true;
}

export async function getCurrentStudyPlan(
  userId: string
): Promise<CurrentStudyPlanResponse> {
  const userObjId = new mongoose.Types.ObjectId(userId);
  const activePlan = await PracticePlanModel.findOne({
    userId: userObjId,
    status: "active",
  }).lean();

  if (!activePlan) {
    return {
      plan: null,
      currentWeekIndex: null,
      isExpiredCycle: false,
      progress: [],
    };
  }

  const serialized = serializePlan(activePlan);
  const weeks = activePlan.weeks ?? [];
  if (weeks.length === 0) {
    return {
      plan: serialized,
      currentWeekIndex: null,
      isExpiredCycle: false,
      progress: [],
    };
  }

  const minDate = weeks[0].startDate;
  const maxDate = weeks[weeks.length - 1].endDate;
  const todayKey = toVnDateKey(new Date());
  const currentWeek =
    weeks.find((w) => todayKey >= w.startDate && todayKey <= w.endDate) ??
    (todayKey < minDate ? weeks[0] : weeks[weeks.length - 1]);
  const isExpiredCycle = todayKey > maxDate;

  const attempts = (await AttemptModel.find({
    studentId: userObjId,
    examKind: "practice",
    status: { $in: ["submitted", "expired"] },
    submittedAt: { $gte: vnDayStartUtc(minDate), $lte: vnDayEndUtc(maxDate) },
    "antiCheatReview.status": { $nin: OUTCOME_EXCLUDED_REVIEW_STATUSES },
  })
    .select("examId skills submittedAt resultDetails.skill resultDetails.groupType")
    .lean()) as unknown as Array<{
    examId: Types.ObjectId;
    skills?: string[];
    submittedAt?: Date;
    resultDetails?: Array<{ skill?: string; groupType?: string }>;
  }>;

  const needsExamMeta = weeks.some((w) =>
    w.items.some((i) => Boolean(i.writingTaskType) || i.part !== undefined)
  );
  const examMetaMap = new Map<
    string,
    { writingTaskTypes: Set<string>; partsBySkill: Map<string, Set<number>> }
  >();

  if (needsExamMeta && attempts.length > 0) {
    const uniqueExamIds = [...new Set(attempts.map((a) => a.examId.toString()))].map(
      (id) => new mongoose.Types.ObjectId(id)
    );
    const examDocs = await ExamModel.find({ _id: { $in: uniqueExamIds } })
      .select(
        "sections.skill sections.part sections.questionGroups.config.writingTaskType"
      )
      .lean();

    for (const ex of examDocs) {
      const writingTaskTypes = new Set<string>();
      const partsBySkill = new Map<string, Set<number>>();
      for (const sec of ex.sections ?? []) {
        const set = partsBySkill.get(sec.skill) ?? new Set<number>();
        if (typeof sec.part === "number") set.add(sec.part);
        partsBySkill.set(sec.skill, set);
        for (const grp of sec.questionGroups ?? []) {
          const wt = (grp.config as { writingTaskType?: unknown } | undefined)
            ?.writingTaskType;
          if (typeof wt === "string" && wt) writingTaskTypes.add(wt);
        }
      }
      examMetaMap.set(ex._id.toString(), { writingTaskTypes, partsBySkill });
    }
  }

  const attemptsWithVnDate = attempts
    .filter((a) => Boolean(a.submittedAt))
    .map((a) => ({
      ...a,
      vnDate: toVnDateKey(a.submittedAt!),
    }));

  const progress: StudyPlanItemProgressDto[] = [];
  for (const week of weeks) {
    const weekAttempts = attemptsWithVnDate.filter(
      (a) => a.vnDate >= week.startDate && a.vnDate <= week.endDate
    );
    for (const item of week.items) {
      const completedCount = weekAttempts.filter((att) =>
        doesAttemptMatchItem(att, item, examMetaMap)
      ).length;
      progress.push({
        itemId: item._id.toString(),
        weekIndex: week.index,
        completedCount,
        targetCount: item.targetCount,
      });
    }
  }

  return {
    plan: serialized,
    currentWeekIndex: currentWeek.index,
    isExpiredCycle,
    progress,
  };
}

export async function getStudentStudyPlan(
  viewer: { id: string; role: string; teacherMode?: TeacherMode },
  studentId: string
): Promise<CurrentStudyPlanResponse> {
  const allowed = await canStaffViewStudent(viewer, studentId);
  if (!allowed) {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Bạn không có quyền xem kế hoạch học tập của học viên này."
    );
  }
  return getCurrentStudyPlan(studentId);
}

export async function regenerateStudentStudyPlan(
  viewer: { id: string; role: string; teacherMode?: TeacherMode },
  studentId: string
): Promise<{ plan: StudyPlanDto }> {
  const allowed = await canStaffViewStudent(viewer, studentId);
  if (!allowed) {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Bạn không có quyền cập nhật kế hoạch học tập của học viên này."
    );
  }
  return regenerateCurrentStudyPlan(studentId);
}
