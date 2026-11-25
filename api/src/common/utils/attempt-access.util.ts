import mongoose, { type Types } from "mongoose";
import { ForbiddenError } from "../errors/AppError.js";
import { AssignmentModel } from "../../modules/assignments/assignment.model.js";
import { ClassModel } from "../../modules/classes/class.model.js";
import { ExamModel } from "../../modules/exams/exam.model.js";

interface OwnershipExamRef {
  _id?: Types.ObjectId | string;
  createdBy?: Types.ObjectId | string;
}

interface OwnershipAssignmentRef {
  _id?: Types.ObjectId | string;
  teacherId?: Types.ObjectId | string;
}

export interface AttemptGradeAccessRef {
  examId?: unknown;
  assignmentId?: unknown;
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

function toIdOrString(value: string): Types.ObjectId | string {
  return /^[0-9a-fA-F]{24}$/.test(value)
    ? new mongoose.Types.ObjectId(value)
    : value;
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

/**
 * Teachers can view attempts from exams/assignments they own OR from students
 * enrolled in any class they teach.
 */
export async function canTeacherViewAttempt(
  attempt: AttemptViewAccessRef,
  teacherId: string,
  role: string
): Promise<boolean> {
  if (role === "admin") return true;
  if (role !== "teacher") return false;

  if (canTeacherGradeAttempt(attempt, teacherId, role)) {
    return true;
  }

  const studentId = extractRefId(attempt.studentId);
  if (!studentId) return false;

  const isClassStudent = await ClassModel.exists({
    teacherId: toIdOrString(teacherId),
    students: toIdOrString(studentId),
  });

  return Boolean(isClassStudent);
}

export async function assertTeacherCanViewAttempt(
  attempt: AttemptViewAccessRef,
  teacherId: string,
  role: string
): Promise<void> {
  const allowed = await canTeacherViewAttempt(attempt, teacherId, role);
  if (!allowed) {
    throw new ForbiddenError(
      "FORBIDDEN",
      "Người dùng không đủ quyền thực hiện hành động."
    );
  }
}

export async function getTeacherAttemptScope(
  teacherId: string
): Promise<TeacherAttemptScope> {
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

  return { studentIds, assignmentIds, examIds, scopeOr };
}
