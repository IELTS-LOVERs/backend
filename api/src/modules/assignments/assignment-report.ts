import { Types } from "mongoose";
import { csvEscape } from "../../common/utils/csv.js";
import type { IAttempt, IAttemptScores } from "../attempts/attempt.model.js";
import { collectExamSkills } from "../exams/exam.mapper.js";
import type { ExamKind, IExamCurriculum } from "../exams/exam.model.js";
import type { SkillType } from "../questions/question.model.js";
import type { AssignmentStatus, IAssignment } from "./assignment.model.js";
import type { BandDistributionBucket, HardestQuestion } from "../analytics/analytics.model.js";

export type SubmissionStatus = "not_started" | "in_progress" | "submitted" | "expired";

export const SUBMISSION_STATUS_PRIORITY: Record<SubmissionStatus, number> = {
  not_started: 0,
  expired: 1,
  in_progress: 2,
  submitted: 3,
};

export interface TeacherAssignmentOverview {
  totalStudents: number;
  submittedCount: number;
  inProgressCount: number;
  notStartedCount: number;
  averageBand: number | null;
  submittedOnTimeCount: number;
  submittedLateCount: number;
  expiredNotSubmittedCount: number;
  pendingWritingCount?: number;
  meanAccuracyPct?: number | null;
  examKind?: ExamKind;
  scoringMode?: "band" | "raw";
}

export interface AssignmentProgressStudent {
  student: {
    id: string;
    fullName: string;
    email: string;
  };
  attemptId: string | null;
  status: SubmissionStatus;
  scores?: IAttemptScores;
  submittedAt?: Date;
  suspicious?: boolean;
  isLateSubmission?: boolean;
  durationSeconds?: number;
  rawScore?: number;
  totalPoints?: number;
  percentage?: number;
  writingGraded?: boolean;
}

export interface AssignmentProgressResult {
  assignment: {
    id: string;
    examId: string;
    examTitle: string;
    examSkills: SkillType[];
    deadline: Date | null;
    maxAttempts: number;
    status: AssignmentStatus;
    class: {
      id: string;
      name: string;
      code: string;
    } | null;
  };
  overview: TeacherAssignmentOverview;
  students: AssignmentProgressStudent[];
  bandDistribution?: BandDistributionBucket[];
  practiceDistribution?: Array<{ bucket: string; count: number }>;
  topMissedQuestions?: HardestQuestion[];
}

export interface TeacherAssignmentSummary {
  id: string;
  examId: string;
  examTitle: string;
  kind: ExamKind;
  type: ExamKind;
  curriculum?: IExamCurriculum;
  classId: string | null;
  className: string | null;
  targetLabel: string;
  studentId: string | null;
  assignedAt?: Date;
  deadline: Date | null;
  status: AssignmentStatus;
  maxAttempts: number;
  shuffleQuestions: boolean;
  showScoreAfterSubmit: boolean;
  stats: { assigned: number; submitted: number; inProgress: number };
}

export interface PopulatedExamRef {
  _id: Types.ObjectId;
  title?: string;
  kind?: ExamKind;
  type?: string;
  curriculum?: IExamCurriculum;
}

export interface PopulatedClassRef {
  _id: Types.ObjectId;
  name?: string;
  students?: Types.ObjectId[];
}

export interface PopulatedStudentRef {
  _id?: Types.ObjectId;
  fullName?: string;
  email?: string;
}

export type PopulatedAssignment = Omit<IAssignment, "examId" | "classId" | "studentId"> & {
  examId?: PopulatedExamRef | null;
  classId?: PopulatedClassRef | null;
  studentId?: PopulatedStudentRef | Types.ObjectId | string | null;
};

export interface AssignmentProgressAccumulator {
  submitted: Set<string>;
  inProgress: Set<string>;
}

export function aggregateAttemptProgressByAssignment(
  attempts: Array<{
    assignmentId?: Types.ObjectId | string | null;
    studentId?: Types.ObjectId | string | null;
    status: string;
  }>
): Map<string, AssignmentProgressAccumulator> {
  const progress = new Map<string, AssignmentProgressAccumulator>();
  for (const attempt of attempts) {
    if (!attempt.assignmentId || !attempt.studentId) continue;

    const key = attempt.assignmentId.toString();
    const entry = progress.get(key) ?? {
      submitted: new Set<string>(),
      inProgress: new Set<string>(),
    };
    const studentKey = attempt.studentId.toString();
    if (attempt.status === "submitted" || attempt.status === "expired") {
      entry.submitted.add(studentKey);
    } else if (attempt.status === "in_progress") {
      entry.inProgress.add(studentKey);
    }
    progress.set(key, entry);
  }
  return progress;
}

export function formatTeacherAssignmentSummary(
  doc: PopulatedAssignment,
  entry?: AssignmentProgressAccumulator
): TeacherAssignmentSummary {
  const exam = doc.examId ?? null;
  const cls = doc.classId ?? null;
  const studentObj = doc.studentId ?? null;
  const studentRef =
    studentObj &&
    typeof studentObj === "object" &&
    ("_id" in studentObj || "fullName" in studentObj || "email" in studentObj)
      ? (studentObj as PopulatedStudentRef)
      : null;
  const studentIdStr = studentRef
    ? studentRef._id?.toString() ?? null
    : typeof studentObj === "string"
      ? studentObj.trim() || null
      : studentObj instanceof Types.ObjectId
        ? studentObj.toString()
        : null;
  const studentLabel = studentRef
    ? studentRef.fullName?.trim() || studentRef.email || "—"
    : "—";

  const itemKind: ExamKind =
    exam?.kind ?? (exam?.type === "practice" ? "practice" : "mock");
  const assigned = cls?.students?.length ?? (studentIdStr ? 1 : 0);

  return {
    id: doc._id.toString(),
    examId: exam?._id?.toString() ?? "",
    examTitle: exam?.title ?? "",
    kind: itemKind,
    type: itemKind,
    curriculum: exam?.curriculum,
    classId: cls?._id?.toString() ?? null,
    className: cls?.name ?? null,
    targetLabel: cls?.name ?? studentLabel,
    studentId: studentIdStr,
    assignedAt: doc.assignedAt,
    deadline: doc.deadline ?? null,
    status: doc.status,
    maxAttempts: doc.maxAttempts,
    shuffleQuestions: doc.shuffleQuestions,
    showScoreAfterSubmit: doc.showScoreAfterSubmit,
    stats: {
      assigned,
      submitted: entry?.submitted.size ?? 0,
      inProgress: entry
        ? [...entry.inProgress].filter((id) => !entry.submitted.has(id)).length
        : 0,
    },
  };
}

export function buildAssignmentStudentProgress(
  studentList: Array<{ id: string; fullName: string; email: string }>,
  attempts: IAttempt[],
  assignmentId: Types.ObjectId | string,
  deadline?: Date | null
): AssignmentProgressStudent[] {
  const assignmentIdStr = assignmentId.toString();

  return studentList.map((student) => {
    const studentAttempts = attempts.filter(
      (a) => a.studentId.toString() === student.id
    );

    if (studentAttempts.length === 0) {
      const deadlinePassed = Boolean(deadline && deadline.getTime() < Date.now());
      return {
        student,
        attemptId: null,
        status: deadlinePassed ? "expired" : "not_started",
      };
    }

    studentAttempts.sort((a, b) => {
      const isCurrentAssignA =
        a.assignmentId?.toString() === assignmentIdStr ? 1 : 0;
      const isCurrentAssignB =
        b.assignmentId?.toString() === assignmentIdStr ? 1 : 0;
      if (isCurrentAssignA !== isCurrentAssignB) {
        return isCurrentAssignB - isCurrentAssignA;
      }

      const prioA = SUBMISSION_STATUS_PRIORITY[a.status] ?? 0;
      const prioB = SUBMISSION_STATUS_PRIORITY[b.status] ?? 0;
      if (prioA !== prioB) {
        return prioB - prioA;
      }

      const timeRefA = a.submittedAt ?? a.updatedAt ?? a.createdAt;
      const timeRefB = b.submittedAt ?? b.updatedAt ?? b.createdAt;
      const timeA = timeRefA ? new Date(timeRefA).getTime() : 0;
      const timeB = timeRefB ? new Date(timeRefB).getTime() : 0;
      return timeB - timeA;
    });

    const bestAttempt = studentAttempts[0];
    const item: AssignmentProgressStudent = {
      student,
      attemptId: bestAttempt._id ? bestAttempt._id.toString() : null,
      status: bestAttempt.status,
    };

    if (bestAttempt.scores) {
      item.scores = bestAttempt.scores;
    }
    if (bestAttempt.submittedAt) {
      item.submittedAt = bestAttempt.submittedAt;
      item.isLateSubmission = bestAttempt.status === "expired" ||
        (bestAttempt.isLateSubmission ?? Boolean(deadline && bestAttempt.submittedAt > deadline));
      if (bestAttempt.startedAt) {
        item.durationSeconds = Math.max(0, Math.round(
          (bestAttempt.submittedAt.getTime() - bestAttempt.startedAt.getTime()) / 1000
        ));
      }
    }
    if (bestAttempt.totalPoints > 0 &&
      (bestAttempt.scores?.listeningRaw != null || bestAttempt.scores?.readingRaw != null)) {
      item.rawScore = (bestAttempt.scores.listeningRaw ?? 0) + (bestAttempt.scores.readingRaw ?? 0);
      item.totalPoints = bestAttempt.totalPoints;
      item.percentage = Math.round(item.rawScore / item.totalPoints * 100);
    }
    if (typeof bestAttempt.suspicious === "boolean") {
      item.suspicious = bestAttempt.suspicious;
    }

    return item;
  });
}

export function buildAssignmentOverview(
  students: AssignmentProgressStudent[]
): TeacherAssignmentOverview {
  const totalStudents = students.length;
  let submittedCount = 0;
  let submittedOnTimeCount = 0;
  let submittedLateCount = 0;
  let expiredNotSubmittedCount = 0;
  let inProgressCount = 0;
  let notStartedCount = 0;

  for (const item of students) {
    if (
      item.status === "submitted" ||
      (item.status === "expired" && item.attemptId !== null)
    ) {
      submittedCount += 1;
      if (item.status === "expired" || item.isLateSubmission) submittedLateCount += 1;
      else submittedOnTimeCount += 1;
    } else if (item.status === "in_progress") {
      inProgressCount += 1;
    } else if (item.status === "not_started") {
      notStartedCount += 1;
    } else if (item.status === "expired") {
      expiredNotSubmittedCount += 1;
    }
  }

  const submittedBands = students
    .filter(
      (item) =>
        (item.status === "submitted" || item.status === "expired") &&
        typeof item.scores?.overallBand === "number" &&
        !Number.isNaN(item.scores.overallBand)
    )
    .map((item) => item.scores!.overallBand!);

  const averageBand =
    submittedBands.length > 0
      ? Math.round(
          (submittedBands.reduce((acc, val) => acc + val, 0) / submittedBands.length) * 10
        ) / 10
      : null;

  return {
    totalStudents,
    submittedCount,
    inProgressCount,
    notStartedCount,
    averageBand,
    submittedOnTimeCount,
    submittedLateCount,
    expiredNotSubmittedCount,
  };
}

export function formatAssignmentProgressResult(
  assignment: {
    _id: Types.ObjectId;
    examId?: unknown;
    classId?: unknown;
    deadline?: Date | null;
    maxAttempts?: number;
    status?: AssignmentStatus;
  },
  studentList: Array<{ id: string; fullName: string; email: string }>,
  attempts: IAttempt[]
): AssignmentProgressResult {
  const students = buildAssignmentStudentProgress(
    studentList,
    attempts,
    assignment._id,
    assignment.deadline
  );
  const overview = buildAssignmentOverview(students);

  const examObj = assignment.examId as {
    _id?: Types.ObjectId;
    title?: string;
    kind?: ExamKind;
    scoringMode?: "band" | "raw";
    sections?: Array<{ skill?: string | null }>;
  } | null;
  const targetExamId = examObj?._id ?? (assignment.examId as Types.ObjectId | undefined);
  const kind = examObj?.kind ?? "mock";
  const scoringMode = kind === "practice" ? "raw" : examObj?.scoringMode ?? "band";
  const percentages = students.flatMap((item) => item.percentage == null ? [] : [item.percentage]);
  const classObj = assignment.classId as {
    _id?: Types.ObjectId;
    name?: string;
    code?: string;
  } | null;

  return {
    assignment: {
      id: assignment._id.toString(),
      examId: targetExamId ? targetExamId.toString() : "",
      examTitle: examObj?.title ?? "",
      examSkills: collectExamSkills(examObj?.sections),
      deadline: assignment.deadline ?? null,
      maxAttempts: assignment.maxAttempts ?? 1,
      status: assignment.status ?? "active",
      class:
        classObj && classObj.name
          ? {
              id: (classObj._id ?? classObj).toString(),
              name: classObj.name,
              code: classObj.code ?? "",
            }
          : null,
    },
    overview: {
      ...overview,
      averageBand: scoringMode === "raw" ? null : overview.averageBand,
      examKind: kind,
      scoringMode,
      meanAccuracyPct: percentages.length ? Math.round(percentages.reduce((sum, val) => sum + val, 0) / percentages.length) : null,
    },
    students,
  };
}

export function formatAssignmentCsv(progress: AssignmentProgressResult): string {
  const header = [
    "Student",
    "Email",
    "Status",
    "Listening",
    "Reading",
    "Writing",
    "Overall",
    "SubmittedAt",
    "Suspicious",
  ];

  const lines = [header.join(",")];

  for (const item of progress.students) {
    const scores = item.scores;

    lines.push(
      [
        csvEscape(item.student.fullName),
        csvEscape(item.student.email),
        csvEscape(item.status),
        csvEscape(scores?.listeningBand ?? ""),
        csvEscape(scores?.readingBand ?? ""),
        csvEscape(scores?.writingBand ?? ""),
        csvEscape(scores?.overallBand ?? ""),
        csvEscape(item.submittedAt ? item.submittedAt.toISOString() : ""),
        csvEscape(item.suspicious === true ? "yes" : "no"),
      ].join(",")
    );
  }

  return lines.join("\n");
}
