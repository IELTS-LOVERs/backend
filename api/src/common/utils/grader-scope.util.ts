import mongoose, { type Types } from "mongoose";
import { ClassModel } from "../../modules/classes/class.model.js";
import { UserModel, type ITeacherProfile, type TeacherMode } from "../../modules/users/user.model.js";

export interface GraderScope {
  mode: TeacherMode;
  studentIds: Types.ObjectId[];
  classIds: Types.ObjectId[];
  canGradeWriting: boolean;
  canGradeSpeaking: boolean;
  canGradePaidRequests: boolean;
}

interface CachedGraderScope {
  scope: GraderScope;
  cachedAt: number;
}

const GRADER_SCOPE_CACHE_TTL_MS = 30_000;
export const GRADER_SCOPE_CACHE_MAX_SIZE = 500;
const graderScopeCache = new Map<string, CachedGraderScope>();

export function getGraderScopeCacheSize(): number {
  return graderScopeCache.size;
}

export function invalidateGraderScopeCache(teacherId?: string): void {
  if (teacherId) {
    graderScopeCache.delete(teacherId);
  } else {
    graderScopeCache.clear();
  }
}

function setCacheEntry(teacherId: string, scope: GraderScope, now: number): void {
  graderScopeCache.delete(teacherId);

  if (graderScopeCache.size >= GRADER_SCOPE_CACHE_MAX_SIZE) {
    for (const [key, value] of graderScopeCache) {
      if (now - value.cachedAt > GRADER_SCOPE_CACHE_TTL_MS) {
        graderScopeCache.delete(key);
      }
    }
  }

  while (graderScopeCache.size >= GRADER_SCOPE_CACHE_MAX_SIZE) {
    const oldestKey = graderScopeCache.keys().next().value;
    if (oldestKey === undefined) break;
    graderScopeCache.delete(oldestKey);
  }

  graderScopeCache.set(teacherId, { scope, cachedAt: now });
}

function cloneScope(scope: GraderScope): GraderScope {
  return {
    ...scope,
    studentIds: [...scope.studentIds],
    classIds: [...scope.classIds],
  };
}

export async function resolveGraderScope(teacherId: string): Promise<GraderScope> {
  if (!mongoose.isValidObjectId(teacherId)) {
    return {
      mode: "full",
      studentIds: [],
      classIds: [],
      canGradeWriting: true,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    };
  }

  const now = Date.now();
  const cached = graderScopeCache.get(teacherId);
  if (cached && now - cached.cachedAt <= GRADER_SCOPE_CACHE_TTL_MS) {
    graderScopeCache.delete(teacherId);
    graderScopeCache.set(teacherId, cached);
    return cloneScope(cached.scope);
  }
  if (cached) {
    graderScopeCache.delete(teacherId);
  }

  const user = await UserModel.findById(teacherId)
    .select("role teacherProfile")
    .lean<{ role?: string; teacherProfile?: ITeacherProfile } | null>();

  const profile = user?.teacherProfile;
  if (!user || user.role !== "teacher" || !profile || profile.mode !== "grader") {
    const fullScope: GraderScope = {
      mode: "full",
      studentIds: [],
      classIds: [],
      canGradeWriting: profile?.canGradeWriting ?? true,
      canGradeSpeaking: profile?.canGradeSpeaking ?? true,
      canGradePaidRequests: profile?.canGradePaidRequests ?? false,
    };
    setCacheEntry(teacherId, fullScope, now);
    return cloneScope(fullScope);
  }

  const assignedClassIds = (profile.assignedClassIds ?? []).filter((id) =>
    mongoose.isValidObjectId(String(id))
  );

  const classes =
    assignedClassIds.length > 0
      ? await ClassModel.find({
          _id: { $in: assignedClassIds },
          status: { $ne: "archived" },
        })
          .select("_id students")
          .lean<Array<{ _id: Types.ObjectId; students?: Types.ObjectId[] }>>()
      : [];

  const studentIdSet = new Set<string>();
  for (const sid of profile.assignedStudentIds ?? []) {
    const str = String(sid);
    if (mongoose.isValidObjectId(str)) {
      studentIdSet.add(str);
    }
  }
  for (const cls of classes) {
    for (const sid of cls.students ?? []) {
      const str = String(sid);
      if (mongoose.isValidObjectId(str)) {
        studentIdSet.add(str);
      }
    }
  }

  const scope: GraderScope = {
    mode: "grader",
    studentIds: Array.from(studentIdSet, (id) => new mongoose.Types.ObjectId(id)),
    classIds: classes.map((cls) => new mongoose.Types.ObjectId(String(cls._id))),
    canGradeWriting: profile.canGradeWriting ?? true,
    canGradeSpeaking: profile.canGradeSpeaking ?? true,
    canGradePaidRequests: profile.canGradePaidRequests ?? false,
  };

  setCacheEntry(teacherId, scope, now);
  return cloneScope(scope);
}
