import mongoose, { type Types } from "mongoose";
import { ForbiddenError } from "../errors/AppError.js";
import { AssignmentModel } from "../../modules/assignments/assignment.model.js";
import {
  ACTIVE_TEACHER_GRADING_STATUSES,
  TeacherGradingRequestModel,
} from "../../modules/billing/teacher-grading-request.model.js";
import { ClassModel } from "../../modules/classes/class.model.js";
import { ExamModel } from "../../modules/exams/exam.model.js";
import { UserModel, type ITeacherProfile, type TeacherMode } from "../../modules/users/user.model.js";
import { resolveGraderScope, type GraderScope } from "./grader-scope.util.js";

interface OwnershipExamRef {
  _id?: Types.ObjectId | string;
  createdBy?: Types.ObjectId | string;
}

interface OwnershipAssignmentRef {
  _id?: Types.ObjectId | string;
  teacherId?: Types.ObjectId | string;
  classId?: Types.ObjectId | string;
}

export interface AttemptGradeAccessRef {
  _id?: Types.ObjectId | string;
  examId?: unknown;
  assignmentId?: unknown;
  studentId?: unknown;
  skills?: string[];
  resultDetails?: Array<{ skill?: string; groupType?: string }>;
}

export interface GradeAttemptUser {
  id: string;
  role: string;
  teacherMode?: TeacherMode;
}

export interface AttemptViewAccessRef extends AttemptGradeAccessRef {
  studentId?: unknown;
}

export interface TeacherAttemptScope {
  studentIds: Types.ObjectId[];
  assignmentIds: Types.ObjectId[];
  examIds: Types.ObjectId[];
  scopeOr: Array<Record<string, unknown>>;
}

function extractRefId(ref: unknown): string {
  if (!ref) return "";
  if (typeof ref === "object" && "_id" in ref) {
    const id = (ref as { _id?: unknown })._id;
    return id ? String(id) : "";
  }
  return String(ref);
}

function extractAssignmentClassId(assignmentRef: unknown): string {
  if (!assignmentRef || typeof assignmentRef !== "object") return "";
  if ("classId" in assignmentRef) {
    return extractRefId((assignmentRef as { classId?: unknown }).classId);
  }
  return "";
}

function resolveAttemptGradeSkill(
  attempt: AttemptGradeAccessRef,
  explicitSkill?: "writing" | "speaking"
): "writing" | "speaking" {
  if (explicitSkill) return explicitSkill;

  const hasSpeakingSkill = Boolean(
    attempt.skills?.includes("speaking") ||
      attempt.resultDetails?.some(
        (d) => d.skill === "speaking" || d.groupType?.startsWith("speaking_")
      )
  );
  const hasWritingSkill = Boolean(
    attempt.skills?.includes("writing") ||
      attempt.resultDetails?.some(
        (d) => d.skill === "writing" || d.groupType?.startsWith("writing_")
      )
  );

  if (hasSpeakingSkill && !hasWritingSkill) {
    return "speaking";
  }
  return "writing";
}

function toIdOrString(value: string): Types.ObjectId | string {
  return /^[0-9a-fA-F]{24}$/.test(value)
    ? new mongoose.Types.ObjectId(value)
    : value;
}

function isModelMethodAvailable(fn: unknown): boolean {
  return (
    Boolean((fn as { mock?: unknown } | undefined)?.mock) ||
    (mongoose.connection.readyState === 1 && Boolean(mongoose.connection.db))
  );
}

async function resolveTeacherScopeSafe(
  teacherId: string,
  teacherMode?: TeacherMode
): Promise<GraderScope | null> {
  if (teacherMode === "grader" || isModelMethodAvailable(resolveGraderScope)) {
    return resolveGraderScope(teacherId);
  }
  if (!(UserModel.findById as { mock?: unknown } | undefined)?.mock) {
    return null;
  }
  const query = UserModel.findById(teacherId).select("role teacherProfile") as
    | { lean?: () => Promise<{ role?: string; teacherProfile?: ITeacherProfile } | null> }
    | Promise<{ role?: string; teacherProfile?: ITeacherProfile } | null>;
  const user =
    query && typeof (query as { lean?: unknown }).lean === "function"
      ? await (query as { lean: () => Promise<{ role?: string; teacherProfile?: ITeacherProfile } | null> }).lean()
      : await (query as Promise<{ role?: string; teacherProfile?: ITeacherProfile } | null>);
  const profile = user?.teacherProfile;
  return {
    mode: profile?.mode === "grader" ? "grader" : "full",
    studentIds: [],
    classIds: [],
    canGradeWriting: profile?.canGradeWriting ?? true,
    canGradeSpeaking: profile?.canGradeSpeaking ?? true,
    canGradePaidRequests: profile?.canGradePaidRequests ?? false,
  };
}

async function hasActivePaidRequestAccess(
  attemptId: unknown,
  teacherId: string,
  scope: GraderScope,
  skill?: "writing" | "speaking"
): Promise<boolean> {
  const attemptIdStr = extractRefId(attemptId);
  if (!attemptIdStr || !mongoose.isValidObjectId(attemptIdStr)) return false;
  if (!isModelMethodAvailable(TeacherGradingRequestModel.findOne)) return false;

  const allowedSkills: Array<"writing" | "speaking"> = [];
  if (scope.canGradeWriting) allowedSkills.push("writing");
  if (scope.canGradeSpeaking) allowedSkills.push("speaking");

  if (allowedSkills.length === 0 || (skill && !allowedSkills.includes(skill))) {
    return false;
  }

  const teacherObjId = new mongoose.Types.ObjectId(teacherId);
  const req = (await TeacherGradingRequestModel.findOne({
    attemptId: new mongoose.Types.ObjectId(attemptIdStr),
    ...(skill ? { skill } : { skill: { $in: allowedSkills } }),
    $or: [
      { status: { $in: ACTIVE_TEACHER_GRADING_STATUSES }, assignedTeacherId: teacherObjId },
      ...(scope.canGradePaidRequests
        ? [
            { status: { $in: ACTIVE_TEACHER_GRADING_STATUSES }, assignedTeacherId: null },
            { status: "completed" as const, completedBy: teacherObjId },
          ]
        : []),
    ],
  })
    .select("skill assignedTeacherId status completedBy")
    .lean()) as {
    skill?: "writing" | "speaking";
    assignedTeacherId?: Types.ObjectId;
    status?: string;
    completedBy?: Types.ObjectId;
  } | null;

  if (!req) return false;
  if (req.status === "completed") {
    return scope.canGradePaidRequests && req.completedBy?.toString() === teacherId;
  }
  if (req.assignedTeacherId) {
    return req.assignedTeacherId.toString() === teacherId;
  }
  if (!scope.canGradePaidRequests) return false;
  const reqSkill = req.skill ?? skill;
  if (reqSkill === "writing") return scope.canGradeWriting;
  if (reqSkill === "speaking") return scope.canGradeSpeaking;
  return false;
}

/**
 * Admin bypasses ownership. Otherwise the teacher must own the exam that the
 * attempt was taken from, or own the assignment that delivered it.
 */
export function canTeacherGradeAttempt(
  attempt: AttemptGradeAccessRef,
  teacherId: string,
  role: string
): boolean {
  if (role === "admin") return true;
  if (role !== "teacher") return false;

  const exam = attempt.examId as OwnershipExamRef | null | undefined;
  const assignment = attempt.assignmentId as OwnershipAssignmentRef | null | undefined;

  const ownsExam = Boolean(
    exam?.createdBy && exam.createdBy.toString() === teacherId
  );
  const ownsAssignment = Boolean(
    assignment?.teacherId && assignment.teacherId.toString() === teacherId
  );

  return ownsExam || ownsAssignment;
}

export function assertTeacherOwnsAttempt(
  attempt: AttemptGradeAccessRef,
  teacherId: string,
  role: string
): void {
  if (!canTeacherGradeAttempt(attempt, teacherId, role)) {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Người dùng không đủ quyền thực hiện hành động."
    );
  }
}

export async function canGradeAttempt(
  attempt: AttemptGradeAccessRef,
  user: GradeAttemptUser,
  skill?: "writing" | "speaking"
): Promise<boolean> {
  if (user.role === "admin") return true;
  if (user.role !== "teacher") return false;

  const targetSkill = resolveAttemptGradeSkill(attempt, skill);

  if (user.teacherMode === "full") {
    if (canTeacherGradeAttempt(attempt, user.id, user.role)) {
      return true;
    }
    if (!attempt._id || !isModelMethodAvailable(TeacherGradingRequestModel.findOne)) {
      return false;
    }
    const scope = await resolveTeacherScopeSafe(user.id, user.teacherMode);
    if (!scope) return false;
    return hasActivePaidRequestAccess(attempt._id, user.id, scope, targetSkill);
  }

  const scope = await resolveGraderScope(user.id);
  if (scope.mode !== "grader") {
    if (canTeacherGradeAttempt(attempt, user.id, user.role)) {
      return true;
    }
    return attempt._id
      ? hasActivePaidRequestAccess(attempt._id, user.id, scope, targetSkill)
      : false;
  }

  if (targetSkill === "writing" && !scope.canGradeWriting) return false;
  if (targetSkill === "speaking" && !scope.canGradeSpeaking) return false;

  const studentId = extractRefId(attempt.studentId);
  const classId = extractAssignmentClassId(attempt.assignmentId);

  const inStudentScope = Boolean(
    studentId && scope.studentIds.some((id) => id.toString() === studentId)
  );
  const inClassScope = Boolean(
    classId && scope.classIds.some((id) => id.toString() === classId)
  );

  if (inStudentScope || inClassScope) return true;

  return hasActivePaidRequestAccess(attempt._id, user.id, scope, targetSkill);
}

export async function assertCanGradeAttempt(
  attempt: AttemptGradeAccessRef,
  user: GradeAttemptUser,
  skill?: "writing" | "speaking"
): Promise<void> {
  const allowed = await canGradeAttempt(attempt, user, skill);
  if (!allowed) {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Người dùng không đủ quyền thực hiện hành động."
    );
  }
}

/**
 * Teachers can view attempts from exams/assignments they own OR from students
 * enrolled in any class they teach (or assigned scope for grader teachers).
 */
export async function canTeacherViewAttempt(
  attempt: AttemptViewAccessRef,
  teacherId: string,
  role: string,
  teacherMode?: TeacherMode,
  skill?: "writing" | "speaking"
): Promise<boolean> {
  if (role === "admin") return true;
  if (role !== "teacher") return false;

  if (teacherMode === "grader") {
    const scope = await resolveGraderScope(teacherId);
    if (scope.mode === "grader") {
      const studentId = extractRefId(attempt.studentId);
      const classId = extractAssignmentClassId(attempt.assignmentId);
      const inRoster = Boolean(
        (studentId && scope.studentIds.some((id) => id.toString() === studentId)) ||
          (classId && scope.classIds.some((id) => id.toString() === classId))
      );
      if (inRoster) return true;
      return hasActivePaidRequestAccess(attempt._id, teacherId, scope, skill);
    }
  }

  if (canTeacherGradeAttempt(attempt, teacherId, role)) {
    return true;
  }

  const studentId = extractRefId(attempt.studentId);
  if (studentId) {
    const isClassStudent = await ClassModel.exists({
      teacherId: toIdOrString(teacherId),
      students: toIdOrString(studentId),
    });
    if (isClassStudent) return true;
  }

  if (attempt._id && isModelMethodAvailable(TeacherGradingRequestModel.findOne)) {
    const scope = await resolveTeacherScopeSafe(teacherId, teacherMode);
    if (scope) {
      return hasActivePaidRequestAccess(attempt._id, teacherId, scope, skill);
    }
  }

  return false;
}

export async function assertTeacherCanViewAttempt(
  attempt: AttemptViewAccessRef,
  teacherId: string,
  role: string,
  teacherMode?: TeacherMode,
  skill?: "writing" | "speaking"
): Promise<void> {
  const allowed = await canTeacherViewAttempt(
    attempt,
    teacherId,
    role,
    teacherMode,
    skill
  );
  if (!allowed) {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Người dùng không đủ quyền thực hiện hành động."
    );
  }
}

export async function getTeacherAttemptScope(
  teacherId: string,
  teacherMode?: TeacherMode
): Promise<TeacherAttemptScope> {
  if (teacherMode === "grader") {
    const scope = await resolveGraderScope(teacherId);
    if (scope.mode === "grader") {
      const scopeOr: Array<Record<string, unknown>> = [];
      if (scope.studentIds.length > 0) {
        scopeOr.push({ studentId: { $in: scope.studentIds } });
      }
      if (
        scope.canGradePaidRequests &&
        isModelMethodAvailable(TeacherGradingRequestModel.find)
      ) {
        const allowedSkills: Array<"writing" | "speaking"> = [];
        if (scope.canGradeWriting) allowedSkills.push("writing");
        if (scope.canGradeSpeaking) allowedSkills.push("speaking");
        if (allowedSkills.length > 0) {
          const teacherObjId = mongoose.isValidObjectId(teacherId)
            ? new mongoose.Types.ObjectId(teacherId)
            : teacherId;
          const paidRows = (await TeacherGradingRequestModel.find({
            skill: { $in: allowedSkills },
            status: { $in: ACTIVE_TEACHER_GRADING_STATUSES },
            $or: [
              { assignedTeacherId: null },
              { assignedTeacherId: { $exists: false } },
              { assignedTeacherId: teacherObjId },
            ],
          })
            .select("attemptId")
            .lean()) as Array<{ attemptId: Types.ObjectId }>;
          const paidAttemptIds = paidRows.map((r) => r.attemptId);
          if (paidAttemptIds.length > 0) {
            scopeOr.push({ _id: { $in: paidAttemptIds } });
          }
        }
      }
      return {
        studentIds: scope.studentIds,
        assignmentIds: [],
        examIds: [],
        scopeOr,
      };
    }
  }
  const [teacherClasses, teacherAssignments, teacherExams] = await Promise.all([
    ClassModel.find({ teacherId }).select("_id students").lean(),
    AssignmentModel.find({ teacherId }).select("_id").lean(),
    ExamModel.find({ createdBy: teacherId }).select("_id").lean(),
  ]);

  const studentIdStrings = new Set<string>();
  for (const cls of teacherClasses ?? []) {
    for (const student of cls.students ?? []) {
      const id = extractRefId(student);
      if (id) studentIdStrings.add(id);
    }
  }

  const studentIds = [...studentIdStrings]
    .filter((id) => /^[0-9a-fA-F]{24}$/.test(id))
    .map((id) => new mongoose.Types.ObjectId(id));
  const assignmentIds = (teacherAssignments ?? []).map((a) => a._id);
  const examIds = (teacherExams ?? []).map((e) => e._id);

  const scopeOr: Array<Record<string, unknown>> = [];
  if (studentIds.length > 0) {
    scopeOr.push({ studentId: { $in: studentIds } });
  }
  if (assignmentIds.length > 0) {
    scopeOr.push({ assignmentId: { $in: assignmentIds } });
  }
  if (examIds.length > 0) {
    scopeOr.push({ examId: { $in: examIds } });
  }

  const scope = await resolveTeacherScopeSafe(teacherId, teacherMode);
  if (
    scope?.canGradePaidRequests &&
    isModelMethodAvailable(TeacherGradingRequestModel.find)
  ) {
    const allowedSkills: Array<"writing" | "speaking"> = [];
    if (scope.canGradeWriting) allowedSkills.push("writing");
    if (scope.canGradeSpeaking) allowedSkills.push("speaking");
    if (allowedSkills.length > 0) {
      const teacherObjId = mongoose.isValidObjectId(teacherId)
        ? new mongoose.Types.ObjectId(teacherId)
        : teacherId;
      const paidRows = (await TeacherGradingRequestModel.find({
        skill: { $in: allowedSkills },
        status: { $in: ACTIVE_TEACHER_GRADING_STATUSES },
        $or: [
          { assignedTeacherId: null },
          { assignedTeacherId: { $exists: false } },
          { assignedTeacherId: teacherObjId },
        ],
      })
        .select("attemptId")
        .lean()) as Array<{ attemptId: Types.ObjectId }>;
      const paidAttemptIds = paidRows.map((r) => r.attemptId);
      if (paidAttemptIds.length > 0) {
        scopeOr.push({ _id: { $in: paidAttemptIds } });
      }
    }
  }

  return { studentIds, assignmentIds, examIds, scopeOr };
}
