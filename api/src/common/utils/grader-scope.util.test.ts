import mongoose from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClassModel } from "../../modules/classes/class.model.js";
import { UserModel } from "../../modules/users/user.model.js";
import {
  GRADER_SCOPE_CACHE_MAX_SIZE,
  getGraderScopeCacheSize,
  invalidateGraderScopeCache,
  resolveGraderScope,
} from "./grader-scope.util.js";

afterEach(() => {
  invalidateGraderScopeCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("resolveGraderScope", () => {
  it("merges assignedStudentIds and non-archived assignedClassIds students without duplicates", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const classAId = new mongoose.Types.ObjectId();
    const classBId = new mongoose.Types.ObjectId();
    const s1 = new mongoose.Types.ObjectId();
    const s2 = new mongoose.Types.ObjectId();
    const s3 = new mongoose.Types.ObjectId();

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: teacherId,
          role: "teacher",
          teacherProfile: {
            mode: "grader",
            assignedClassIds: [classAId, classBId],
            assignedStudentIds: [s1, s2],
            canGradeWriting: true,
            canGradeSpeaking: false,
            canGradePaidRequests: true,
          },
        }),
      }),
    } as never);

    let capturedClassFilter: Record<string, unknown> | undefined;
    vi.spyOn(ClassModel, "find").mockImplementationOnce((filter) => {
      capturedClassFilter = filter as Record<string, unknown>;
      return {
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValue([
            { _id: classAId, students: [s2, s3] },
          ]),
        }),
      } as never;
    });

    const scope = await resolveGraderScope(teacherId.toString());

    expect(capturedClassFilter).toEqual({
      _id: { $in: [classAId, classBId] },
      status: { $ne: "archived" },
    });
    expect(scope.mode).toBe("grader");
    expect(scope.classIds.map(String)).toEqual([classAId.toString()]);
    expect(scope.studentIds.map(String)).toEqual([
      s1.toString(),
      s2.toString(),
      s3.toString(),
    ]);
    expect(scope.canGradeWriting).toBe(true);
    expect(scope.canGradeSpeaking).toBe(false);
    expect(scope.canGradePaidRequests).toBe(true);
  });

  it("returns mode='full' and empty scope when teacher has no profile or mode is full", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValue({
          _id: teacherId,
          role: "teacher",
        }),
      }),
    } as never);
    const classSpy = vi.spyOn(ClassModel, "find");

    const scope = await resolveGraderScope(teacherId.toString());
    expect(scope).toEqual({
      mode: "full",
      studentIds: [],
      classIds: [],
      canGradeWriting: true,
      canGradeSpeaking: true,
      canGradePaidRequests: false,
    });
    expect(classSpy).not.toHaveBeenCalled();
  });

  it("caches scope for 30s TTL and refreshes on expiry or invalidation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-01T00:00:00.000Z"));

    const teacherId = new mongoose.Types.ObjectId();
    const s1 = new mongoose.Types.ObjectId();
    const findSpy = vi.spyOn(UserModel, "findById").mockImplementation(() => ({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          _id: teacherId,
          role: "teacher",
          teacherProfile: {
            mode: "grader",
            assignedClassIds: [],
            assignedStudentIds: [s1],
            canGradeWriting: true,
            canGradeSpeaking: true,
          },
        }),
      }),
    }) as never);

    await resolveGraderScope(teacherId.toString());
    await resolveGraderScope(teacherId.toString());
    expect(findSpy).toHaveBeenCalledTimes(1);

    invalidateGraderScopeCache(teacherId.toString());
    await resolveGraderScope(teacherId.toString());
    expect(findSpy).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(30_001);
    await resolveGraderScope(teacherId.toString());
    expect(findSpy).toHaveBeenCalledTimes(3);
  });

  it("evicts oldest LRU entry when exceeding max 500 entries", async () => {
    const ids = Array.from({ length: GRADER_SCOPE_CACHE_MAX_SIZE + 1 }, () =>
      new mongoose.Types.ObjectId().toString()
    );
    const findSpy = vi.spyOn(UserModel, "findById").mockImplementation(() => ({
      select: vi.fn().mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          role: "teacher",
          teacherProfile: {
            mode: "grader",
            assignedClassIds: [],
            assignedStudentIds: [],
          },
        }),
      }),
    }) as never);

    for (let i = 0; i < GRADER_SCOPE_CACHE_MAX_SIZE; i += 1) {
      await resolveGraderScope(ids[i]);
    }
    expect(getGraderScopeCacheSize()).toBe(GRADER_SCOPE_CACHE_MAX_SIZE);
    expect(findSpy).toHaveBeenCalledTimes(GRADER_SCOPE_CACHE_MAX_SIZE);

    // Promote entry 0 to MRU
    await resolveGraderScope(ids[0]);
    expect(findSpy).toHaveBeenCalledTimes(GRADER_SCOPE_CACHE_MAX_SIZE);

    // Insert 501st -> entry 1 evicted, entry 0 still cached
    await resolveGraderScope(ids[GRADER_SCOPE_CACHE_MAX_SIZE]);
    expect(getGraderScopeCacheSize()).toBe(GRADER_SCOPE_CACHE_MAX_SIZE);
    expect(findSpy).toHaveBeenCalledTimes(GRADER_SCOPE_CACHE_MAX_SIZE + 1);

    await resolveGraderScope(ids[0]);
    expect(findSpy).toHaveBeenCalledTimes(GRADER_SCOPE_CACHE_MAX_SIZE + 1);

    await resolveGraderScope(ids[1]);
    expect(findSpy).toHaveBeenCalledTimes(GRADER_SCOPE_CACHE_MAX_SIZE + 2);
  });
});
