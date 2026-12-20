import { Types } from "mongoose";
import { countsTowardMockBand } from "../attempts/attempt-band.util.js";
import {
  AttemptModel,
  OUTCOME_EXCLUDED_REVIEW_STATUSES,
  type IAttempt,
} from "../attempts/attempt.model.js";
import { AssignmentModel } from "../assignments/assignment.model.js";
import {
  buildAssignmentOverview,
  buildAssignmentStudentProgress,
} from "../assignments/assignment-report.js";
import { ClassModel, type IClass } from "../classes/class.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { WritingReviewModel } from "../grading/writing-review.model.js";
import { MediaModel } from "../media/media.model.js";
import { addDays, getMondayKey, toVnDateKey, vnDayStartUtc } from "../practice/vn-date.util.js";
import { computeExamDeadlineMeta } from "../users/student-tracking.util.js";
import { UserModel } from "../users/user.model.js";

const HOUR = 3_600_000;
const DAY = HOUR * 24;
const OUTCOME_FILTER = { "antiCheatReview.status": { $nin: OUTCOME_EXCLUDED_REVIEW_STATUSES } };
const submittedStatuses = ["submitted", "expired"] as const;
const emptySla = () => ({ under24h: 0, between24And48h: 0, over48h: 0 });
const average = (numbers: number[]) =>
  numbers.length
    ? Math.round((numbers.reduce((sum, value) => sum + value, 0) * 10) / numbers.length) / 10
    : null;

function slaTier(waitingHours: number) {
  return waitingHours > 48 ? "overdue_48h" : waitingHours >= 24 ? "warning_24h" : "normal";
}

function countSla(items: Array<{ waitingHours: number }>) {
  const counts = emptySla();
  for (const { waitingHours } of items) {
    const tier = slaTier(waitingHours);
    counts[
      tier === "overdue_48h" ? "over48h" : tier === "warning_24h" ? "between24And48h" : "under24h"
    ]++;
  }
  return counts;
}

async function getWritingSla(now: Date, teacherId?: string, classId?: string) {
  const teacher = teacherId ? new Types.ObjectId(teacherId) : undefined;
  const selectedClass = classId ? new Types.ObjectId(classId) : undefined;
  const rows = await AttemptModel.aggregate<{
    _id: Types.ObjectId;
    assignmentId?: Types.ObjectId;
    classId?: Types.ObjectId;
    teacherId?: Types.ObjectId;
    studentName?: string;
    examTitle?: string;
    className?: string;
    submittedAt: Date;
    suspicious?: boolean;
    wordCount: number;
  }>([
    {
      $match: {
        status: { $in: submittedStatuses },
        submittedAt: { $type: "date" },
        ...OUTCOME_FILTER,
      },
    },
    {
      $lookup: {
        from: ExamModel.collection.name,
        localField: "examId",
        foreignField: "_id",
        pipeline: [
          { $match: { "sections.skill": "writing" } },
          { $project: { title: 1, createdBy: 1 } },
        ],
        as: "exam",
      },
    },
    { $unwind: "$exam" },
    {
      $lookup: {
        from: AssignmentModel.collection.name,
        localField: "assignmentId",
        foreignField: "_id",
        pipeline: [{ $project: { classId: 1, teacherId: 1 } }],
        as: "assignment",
      },
    },
    { $set: { assignment: { $first: "$assignment" } } },
    ...(teacher
      ? [{ $match: { $or: [{ "exam.createdBy": teacher }, { "assignment.teacherId": teacher }] } }]
      : []),
    ...(selectedClass ? [{ $match: { "assignment.classId": selectedClass } }] : []),
    {
      $lookup: {
        from: WritingReviewModel.collection.name,
        localField: "_id",
        foreignField: "attemptId",
        pipeline: [{ $limit: 1 }, { $project: { _id: 1 } }],
        as: "review",
      },
    },
    { $match: { "review.0": { $exists: false } } },
    {
      $lookup: {
        from: UserModel.collection.name,
        localField: "studentId",
        foreignField: "_id",
        pipeline: [{ $project: { fullName: 1 } }],
        as: "student",
      },
    },
    {
      $lookup: {
        from: ClassModel.collection.name,
        localField: "assignment.classId",
        foreignField: "_id",
        pipeline: [{ $project: { name: 1 } }],
        as: "class",
      },
    },
    { $sort: { submittedAt: 1, _id: 1 } },
    {
      $project: {
        assignmentId: 1,
        submittedAt: 1,
        suspicious: 1,
        classId: "$assignment.classId",
        examTitle: "$exam.title",
        teacherId: { $ifNull: ["$assignment.teacherId", "$exam.createdBy"] },
        studentName: { $first: "$student.fullName" },
        className: { $first: "$class.name" },
        wordCount: {
          $sum: {
            $map: {
              input: {
                $filter: {
                  input: { $ifNull: ["$resultDetails", []] },
                  as: "answer",
                  cond: { $eq: ["$$answer.skill", "writing"] },
                },
              },
              as: "answer",
              in: {
                $size: {
                  $regexFindAll: {
                    input: { $ifNull: ["$$answer.studentAnswer", ""] },
                    regex: /\S+/,
                  },
                },
              },
            },
          },
        },
      },
    },
  ]);
  return rows.map((row) => ({
    ...row,
    waitingHours: Math.max(0, (+now - +row.submittedAt) / HOUR),
  }));
}

type TriageAttempt = Pick<IAttempt, "scores" | "scoringMode" | "examKind" | "examPurpose" | "examId" | "totalPoints">;
function isRaw(attempt: TriageAttempt) {
  return attempt.examKind === "practice" || attempt.scoringMode === "raw";
}

function practicePct(attempt: TriageAttempt): number | null {
  if (
    !isRaw(attempt) ||
    !attempt.totalPoints ||
    (attempt.scores?.listeningRaw == null && attempt.scores?.readingRaw == null)
  )
    return null;
  return (
    (((attempt.scores.listeningRaw ?? 0) + (attempt.scores.readingRaw ?? 0)) * 100) /
    attempt.totalPoints
  );
}

function bucketBy<T>(rows: T[], id: (row: T) => string | undefined) {
  const buckets = new Map<string, T[]>();
  for (const row of rows) {
    const key = id(row);
    if (!key) continue;
    const bucket = buckets.get(key);
    if (bucket) bucket.push(row);
    else buckets.set(key, [row]);
  }
  return buckets;
}

export type DashboardClass = Pick<
  IClass,
  "_id" | "name" | "code" | "students" | "targetBand" | "schedule" | "createdAt" | "status"
>;
type DashboardAttempt = TriageAttempt &
  Pick<IAttempt, "studentId" | "submittedAt" | "questionCount" | "blankCount">;
type QuestionTriageRow = {
  questionId: string;
  questionNumber: number;
  groupType: string;
  skill: "listening" | "reading";
  totalSubmitted: number;
};

export async function getTeacherIntelligence(
  classes: DashboardClass[],
  teacherId: string | undefined,
  classId: string | undefined,
  attemptScope: Record<string, unknown>,
  now = new Date()
) {
  const classesById = new Map(classes.map((row) => [String(row._id), row]));
  const classIds = classes.map((row) => row._id);
  const studentIds = [...new Set(classes.flatMap((row) => (row.students ?? []).map(String)))];
  const [assignments, students, writing, studentAttempts, suspiciousAttemptsCount] =
    await Promise.all([
      AssignmentModel.find({
        status: "active",
        $or: [
          { classId: { $in: classIds } },
          ...(!classId && studentIds.length
            ? [{ studentId: { $in: studentIds }, ...(teacherId ? { teacherId } : {}) }]
            : []),
        ],
      })
        .select("examId classId studentId deadline assignedAt")
        .lean(),
      UserModel.find({ _id: { $in: studentIds } })
        .select("fullName email targetBand examDate parentPhone phone classLevelLabel")
        .lean(),
      getWritingSla(now, teacherId, classId),
      AttemptModel.find({
        studentId: { $in: studentIds },
        submittedAt: { $type: "date" },
        status: { $in: submittedStatuses },
        ...OUTCOME_FILTER,
      })
        .select(
          "studentId submittedAt scores examId examKind examPurpose scoringMode totalPoints questionCount blankCount"
        )
        .populate("examId", "kind purpose scoringMode")
        .sort({ submittedAt: -1, _id: -1 })
        .lean<DashboardAttempt[]>(),
      AttemptModel.countDocuments({
        ...attemptScope,
        suspicious: true,
        "antiCheatReview.status": { $in: ["pending", null] },
      }),
    ]);
  const [exams, assignmentAttempts] = await Promise.all([
    ExamModel.find({ _id: { $in: assignments.map((row) => row.examId) } })
      .select("title kind scoringMode sections.skill sections.questionGroups.questions._id")
      .lean(),
    AttemptModel.find({ assignmentId: { $in: assignments.map((row) => row._id) } })
      .select(
        "studentId assignmentId status scores isLateSubmission submittedAt startedAt totalPoints resultDetails.questionId resultDetails.questionNumber resultDetails.skill resultDetails.groupType resultDetails.isCorrect antiCheatReview.status"
      )
      .lean(),
  ]);
  const examsById = new Map(exams.map((row) => [String(row._id), row]));
  const studentsById = new Map(students.map((student) => [String(student._id), student]));
  const attemptsByAssignment = bucketBy(assignmentAttempts, (row) => row.assignmentId?.toString());
  const pendingByAssignment = bucketBy(writing, (row) => row.assignmentId?.toString());
  const attemptsByStudent = bucketBy(studentAttempts, (row) => row.studentId?.toString());
  const risksByClass = new Map<string, number>();
  const deadlinesByClass = new Map<
    string,
    Map<string, { eligible: number; onTime: number; missed: number }>
  >();
  const topMissedQuestions: Array<
    QuestionTriageRow & {
      assignmentId: string;
      assignmentTitle: string;
      className: string | null;
      wrongRatePct: number;
    }
  > = [];
  const deadlineWindow = +now - 30 * DAY;

  const assignmentTriage = assignments
    .flatMap((assignment) => {
      const id = String(assignment._id);
      const cls = classesById.get(String(assignment.classId));
      const exam = examsById.get(String(assignment.examId));
      if (!exam) return [];
      const roster = (cls?.students ?? (assignment.studentId ? [assignment.studentId] : [])).map(
        (studentId) => {
          const student = studentsById.get(String(studentId));
          return {
            id: String(studentId),
            fullName: student?.fullName ?? "",
            email: student?.email ?? "",
          };
        }
      );
      const attempts = attemptsByAssignment.get(id) ?? [];
      const progress = buildAssignmentStudentProgress(
        roster,
        attempts as IAttempt[],
        assignment._id,
        assignment.deadline
      );
      const summary = buildAssignmentOverview(progress);
      const deadline = assignment.deadline;

      if (cls && deadline && +deadline >= deadlineWindow && deadline <= now) {
        const classKey = String(cls._id);
        const engagement = deadlinesByClass.get(classKey) ?? new Map();
        for (const row of progress) {
          const counts = engagement.get(row.student.id) ?? { eligible: 0, onTime: 0, missed: 0 };
          counts.eligible++;
          if (row.submittedAt && !row.isLateSubmission) counts.onTime++;
          if (!row.submittedAt) counts.missed++;
          engagement.set(row.student.id, counts);
        }
        deadlinesByClass.set(classKey, engagement);
      }

      const questionRows = new Map<string, QuestionTriageRow & { incorrect: number }>();
      for (const attempt of attempts) {
        if (
          !attempt.submittedAt ||
          OUTCOME_EXCLUDED_REVIEW_STATUSES.some(
            (status) => status === attempt.antiCheatReview?.status
          )
        )
          continue;
        for (const result of attempt.resultDetails ?? []) {
          if (
            (result.skill !== "listening" && result.skill !== "reading") ||
            !result.groupType ||
            !result.questionNumber
          )
            continue;
          const questionId = String(result.questionId);
          const row = questionRows.get(questionId) ?? {
            questionId,
            questionNumber: result.questionNumber,
            groupType: result.groupType,
            skill: result.skill,
            incorrect: 0,
            totalSubmitted: 0,
          };
          row.totalSubmitted++;
          row.incorrect += Number(!result.isCorrect);
          questionRows.set(questionId, row);
        }
      }
      topMissedQuestions.push(
        ...[...questionRows.values()]
          .filter((row) => row.incorrect > 0)
          .map(({ incorrect, ...row }) => ({
            ...row,
            assignmentId: id,
            assignmentTitle: exam.title,
            className: cls?.name ?? null,
            wrongRatePct: Math.round((incorrect / row.totalSubmitted) * 100),
          }))
      );

      return [
        {
          assignmentId: id,
          examId: String(exam._id),
          examTitle: exam.title,
          examKind: exam.kind ?? "mock",
          classId: cls ? String(cls._id) : null,
          className: cls?.name ?? null,
          deadline: deadline ?? null,
          totalStudents: summary.totalStudents,
          submittedOnTimeCount: summary.submittedOnTimeCount,
          submittedLateCount: summary.submittedLateCount,
          inProgressCount: summary.inProgressCount,
          notStartedCount: summary.notStartedCount,
          expiredNotSubmittedCount: summary.expiredNotSubmittedCount,
          pendingWritingCount: pendingByAssignment.get(id)?.length ?? 0,
        },
      ];
    })
    .sort((a, b) => {
      const dateA = a.deadline ? +a.deadline : Infinity;
      const dateB = b.deadline ? +b.deadline : Infinity;
      if (dateA >= +now !== dateB >= +now) return dateA >= +now ? -1 : 1;
      return dateA >= +now ? dateA - dateB : dateB - dateA;
    });

  const classBandById = new Map<string, number[]>();
  const atRiskStudents = classes
    .flatMap((cls) => {
      const classKey = String(cls._id);
      return (cls.students ?? []).flatMap((studentId) => {
        const id = String(studentId);
        const student = studentsById.get(id);
        if (!student) return [];
        const attempts = attemptsByStudent.get(id) ?? [];
        const bands = attempts.flatMap((row) =>
          countsTowardMockBand(row) && row.scores?.overallBand != null ? [row.scores.overallBand] : []
        );
        const accuracy = attempts.flatMap((row) => practicePct(row) ?? []);
        const rollingBand = average(bands.slice(0, 3));
        if (rollingBand !== null) {
          const classBands = classBandById.get(classKey) ?? [];
          classBands.push(rollingBand);
          classBandById.set(classKey, classBands);
        }
        const lastAttempt = attempts[0]?.submittedAt;
        const days = Math.floor((+now - +(lastAttempt ?? cls.createdAt ?? now)) / DAY);
        const signals: Array<{ code: string; severity: "warning" | "critical"; label: string }> =
          [];
        if (days >= 7)
          signals.push({
            code: days >= 14 ? "INACTIVE_14D" : "INACTIVE_7D",
            severity: days >= 14 ? "critical" : "warning",
            label: `Nghỉ ${days} ngày`,
          });
        const previousBand = average(bands.slice(3, 6));
        const latestAccuracy = average(accuracy.slice(0, 3));
        const previousAccuracy = average(accuracy.slice(3, 6));
        if (rollingBand !== null && previousBand !== null && previousBand - rollingBand >= 0.5) {
          signals.push({
            code: "SCORE_DROP",
            severity: "critical",
            label: `Tụt ${(previousBand - rollingBand).toFixed(1)} Band`,
          });
        } else if (
          latestAccuracy !== null &&
          previousAccuracy !== null &&
          previousAccuracy - latestAccuracy >= 15
        ) {
          signals.push({
            code: "SCORE_DROP",
            severity: "critical",
            label: `Độ chính xác giảm ${Math.round(previousAccuracy - latestAccuracy)} điểm %`,
          });
        }
        const engagement = deadlinesByClass.get(classKey)?.get(id);
        const onTime = engagement
          ? Math.round((engagement.onTime * 100) / engagement.eligible)
          : null;
        if (engagement && (engagement.missed >= 2 || (engagement.eligible >= 2 && onTime! < 60))) {
          signals.push({
            code: "MISSED_DEADLINES",
            severity: "critical",
            label: engagement.missed
              ? `Lỡ ${engagement.missed} bài giao`
              : `Nộp đúng hạn ${onTime}%`,
          });
        }
        const blankRate = average(
          attempts
            .filter((row) => row.questionCount > 0 && row.blankCount != null)
            .slice(0, 2)
            .map((row) => (row.blankCount! * 100) / row.questionCount)
        );
        if (blankRate !== null && blankRate >= 20)
          signals.push({
            code: "HIGH_BLANK_RATE",
            severity: "warning",
            label: `Bỏ trống ${Math.round(blankRate)}%`,
          });
        if (!signals.length) return [];
        risksByClass.set(classKey, (risksByClass.get(classKey) ?? 0) + 1);
        return [
          {
            studentId: id,
            fullName: student.fullName,
            classId: classKey,
            className: cls.name,
            rollingBand,
            targetBand: student.targetBand ?? cls.targetBand ?? null,
            daysSinceLastAttempt: lastAttempt ? days : null,
            onTimeCompletionRate30d: onTime,
            signals,
          },
        ];
      });
    })
    .sort(
      (a, b) =>
        b.signals.filter((signal) => signal.severity === "critical").length -
          a.signals.filter((signal) => signal.severity === "critical").length ||
        b.signals.length - a.signals.length
    );

  const triageByClass = bucketBy(assignmentTriage, (row) => row.classId ?? undefined);

  // Students whose IELTS exam is within the upcoming 2-month (0..60 day) window.
  const upcomingExamStudents = students
    .flatMap((student) => {
      const id = String(student._id);
      const examMeta = computeExamDeadlineMeta(student.examDate, now);
      if (!examMeta.isExamWithinTwoMonths || examMeta.daysToExam === null) return [];
      const studentClasses = classes.filter((cls) =>
        (cls.students ?? []).some((sId) => String(sId) === id)
      );
      const studentHistory = attemptsByStudent.get(id) ?? [];
      const rollingBand = average(
        studentHistory
          .filter((row) => countsTowardMockBand(row) && typeof row.scores?.overallBand === "number")
          .slice(0, 5)
          .map((row) => row.scores?.overallBand as number)
      );
      return [
        {
          studentId: id,
          fullName: student.fullName ?? "Học viên",
          email: student.email ?? "",
          targetBand: student.targetBand ?? studentClasses[0]?.targetBand ?? null,
          examDate: student.examDate ?? null,
          daysToExam: examMeta.daysToExam,
          parentPhone: student.parentPhone ?? null,
          phone: student.phone ?? null,
          classLevelLabel: student.classLevelLabel ?? null,
          classIds: studentClasses.map((cls) => String(cls._id)),
          classNames: studentClasses.map((cls) => cls.name),
          rollingBand,
        },
      ];
    })
    .sort((a, b) => a.daysToExam - b.daysToExam || a.fullName.localeCompare(b.fullName, "vi"));

  return {
    suspiciousAttemptsCount,
    upcomingExamStudents,
    upcomingExamCount: upcomingExamStudents.length,
    classSummaries: classes.map((cls) => {
      const id = String(cls._id);
      const active = (triageByClass.get(id) ?? []).filter(
        (row) => !row.deadline || row.deadline >= now
      );
      const seats = active.reduce((sum, row) => sum + row.totalStudents, 0);
      const submitted = active.reduce(
        (sum, row) => sum + row.submittedOnTimeCount + row.submittedLateCount,
        0
      );
      return {
        classId: id,
        name: cls.name,
        code: cls.code,
        targetBand: cls.targetBand ?? null,
        nextSessionAt: cls.schedule?.nextSessionAt ?? null,
        studentsCount: cls.students?.length ?? 0,
        rollingClassBand: average(classBandById.get(id) ?? []),
        atRiskCount: risksByClass.get(id) ?? 0,
        activeCompletionRatePct: seats ? Math.round((submitted * 100) / seats) : null,
      };
    }),
    assignmentTriage,
    writingSlaSummary: {
      ...countSla(writing),
      urgentItems: writing.slice(0, 8).map((row) => ({
        attemptId: String(row._id),
        classId: row.classId?.toString() ?? null,
        className: row.className ?? null,
        examTitle: row.examTitle ?? "Bài Writing",
        studentName: row.studentName ?? "Học viên",
        submittedAt: row.submittedAt,
        waitingHours: Math.floor(row.waitingHours),
        slaTier: slaTier(row.waitingHours),
        wordCount: row.wordCount,
        hasSuspiciousActivity: Boolean(row.suspicious),
      })),
    },
    atRiskStudents,
    topMissedQuestions: topMissedQuestions
      .sort((a, b) => b.wrongRatePct - a.wrongRatePct || b.totalSubmitted - a.totalSubmitted)
      .slice(0, 8),
  };
}

export async function getAdminOperations(now = new Date()) {
  const today = toVnDateKey(now);
  const todayStart = vnDayStartUtc(today);
  const weekStart = vnDayStartUtc(addDays(today, -6));
  const previousStart = vnDayStartUtc(addDays(today, -13));
  const currentMonday = getMondayKey(today);
  const firstMonday = addDays(currentMonday, -7 * 7);
  const pendingBefore = new Date(+now - DAY);
  const staleBefore = new Date(+now - 14 * DAY);
  const [
    students,
    studentDau,
    studentWau,
    previousStudentWau,
    teachers,
    classes,
    overdueUsers,
    oldestPending,
    writing,
    velocity,
    media,
  ] = await Promise.all([
    UserModel.countDocuments({ role: "student" }),
    UserModel.countDocuments({ role: "student", lastActiveAt: { $gte: todayStart, $lte: now } }),
    UserModel.countDocuments({ role: "student", lastActiveAt: { $gte: weekStart, $lte: now } }),
    UserModel.countDocuments({
      role: "student",
      lastActiveAt: { $gte: previousStart, $lt: weekStart },
    }),
    UserModel.find({ role: "teacher" }).select("fullName lastActiveAt status").lean(),
    ClassModel.find({ status: { $ne: "archived" } })
      .select("name code teacherId students lastActivityAt createdAt")
      .lean(),
    UserModel.countDocuments({ status: "pending", createdAt: { $lt: pendingBefore } }),
    UserModel.findOne({ status: "pending" }).sort({ createdAt: 1 }).select("createdAt").lean(),
    getWritingSla(now),
    AttemptModel.aggregate<{
      _id: Date;
      mockCount: number;
      practiceCount: number;
      students: Types.ObjectId[];
    }>([
      {
        $match: {
          status: { $in: submittedStatuses },
          submittedAt: { $gte: vnDayStartUtc(firstMonday), $lte: now },
          ...OUTCOME_FILTER,
        },
      },
      {
        $group: {
          _id: {
            $dateTrunc: {
              date: "$submittedAt",
              unit: "week",
              startOfWeek: "monday",
              timezone: "Asia/Ho_Chi_Minh",
            },
          },
          mockCount: {
            $sum: {
              $cond: [
                { $or: [{ $eq: ["$examKind", "practice"] }, { $eq: ["$scoringMode", "raw"] }] },
                0,
                1,
              ],
            },
          },
          practiceCount: {
            $sum: {
              $cond: [
                { $or: [{ $eq: ["$examKind", "practice"] }, { $eq: ["$scoringMode", "raw"] }] },
                1,
                0,
              ],
            },
          },
          students: { $addToSet: "$studentId" },
        },
      },
    ]),
    MediaModel.aggregate<{ _id: { status: string; type: string }; count: number; bytes: number }>([
      {
        $match: {
          $or: [{ status: "confirmed" }, { status: "pending", createdAt: { $lt: pendingBefore } }],
        },
      },
      {
        $group: {
          _id: { status: "$status", type: "$type" },
          count: { $sum: 1 },
          bytes: { $sum: "$size" },
        },
      },
    ]),
  ]);
  const teacherById = new Map(teachers.map((teacher) => [String(teacher._id), teacher]));
  const classesByTeacher = bucketBy(classes, (cls) => cls.teacherId?.toString());
  const writingByTeacher = bucketBy(writing, (row) => row.teacherId?.toString());
  const velocityByWeek = new Map(velocity.map((row) => [toVnDateKey(row._id), row]));
  const weeklyVelocity = Array.from({ length: 8 }, (_, index) => {
    const weekKey = addDays(firstMonday, index * 7);
    const row = velocityByWeek.get(weekKey);
    return {
      weekKey,
      label: `${weekKey.slice(8)}/${weekKey.slice(5, 7)}`,
      mockCount: row?.mockCount ?? 0,
      practiceCount: row?.practiceCount ?? 0,
      activeStudents: row?.students.length ?? 0,
    };
  });
  const writingSlaBacklog = {
    ...countSla(writing),
    totalPending: writing.length,
    byTeacher: [...writingByTeacher]
      .map(([teacherId, queue]) => ({
        teacherId,
        teacherName: teacherById.get(teacherId)?.fullName ?? "Giáo viên",
        ...countSla(queue),
        total: queue.length,
        oldestWaitingHours: Math.floor(queue[0].waitingHours),
      }))
      .sort((a, b) => b.over48h - a.over48h || b.total - a.total),
  };
  const audio = media.find(({ _id }) => _id.status === "confirmed" && _id.type === "audio");
  const image = media.find(({ _id }) => _id.status === "confirmed" && _id.type === "image");
  const orphaned = media.filter(({ _id }) => _id.status === "pending");
  return {
    learningHealth: {
      studentDau,
      studentWau,
      previousStudentWau,
      totalStudents: students,
      wauDeltaPct: previousStudentWau
        ? Math.round(((studentWau - previousStudentWau) * 100) / previousStudentWau)
        : null,
      teacherWau: teachers.filter(
        (teacher) =>
          teacher.lastActiveAt && teacher.lastActiveAt >= weekStart && teacher.lastActiveAt <= now
      ).length,
      stickinessPct: studentWau ? Math.round((studentDau * 100) / studentWau) : 0,
      weeklyVelocity,
    },
    bottlenecks: {
      pendingUsersOver24h: overdueUsers,
      oldestPendingHours: oldestPending
        ? Math.floor((+now - +oldestPending.createdAt) / HOUR)
        : null,
      writingSlaBacklog,
      staleClasses: classes
        .filter((cls) => (cls.lastActivityAt ?? cls.createdAt) <= staleBefore)
        .map((cls) => ({
          classId: String(cls._id),
          name: cls.name,
          code: cls.code,
          studentsCount: cls.students?.length ?? 0,
          teacherName: teacherById.get(String(cls.teacherId))?.fullName ?? "Giáo viên",
          daysInactive: Math.floor((+now - +(cls.lastActivityAt ?? cls.createdAt)) / DAY),
        }))
        .sort((a, b) => b.daysInactive - a.daysInactive),
      inactiveTeachers: teachers
        .filter(
          (teacher) =>
            teacher.status === "active" &&
            (!teacher.lastActiveAt || teacher.lastActiveAt <= staleBefore)
        )
        .filter((teacher) => classesByTeacher.has(String(teacher._id)))
        .map((teacher) => ({
          teacherId: String(teacher._id),
          fullName: teacher.fullName,
          activeClassesCount: classesByTeacher.get(String(teacher._id))!.length,
          daysSinceLastActivity: teacher.lastActiveAt
            ? Math.floor((+now - +teacher.lastActiveAt) / DAY)
            : null,
        })),
    },
    storageStats: {
      mediaCount: (audio?.count ?? 0) + (image?.count ?? 0),
      totalStorageBytes: (audio?.bytes ?? 0) + (image?.bytes ?? 0),
      audioCount: audio?.count ?? 0,
      audioBytes: audio?.bytes ?? 0,
      imageCount: image?.count ?? 0,
      imageBytes: image?.bytes ?? 0,
      orphanedPendingCount: orphaned.reduce((sum, row) => sum + row.count, 0),
      orphanedPendingBytes: orphaned.reduce((sum, row) => sum + row.bytes, 0),
    },
  };
}
