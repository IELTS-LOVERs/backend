import type { Server } from "node:http";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { EXAM_GRACE_PERIOD_SECONDS } from "../../config/constants.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { signAccessToken } from "../auth/auth.service.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { AttemptModel } from "./attempt.model.js";
import { autosaveAnswers } from "./attempt-lifecycle.service.js";
import { AutosaveAnswersSchema, TelemetryDeltaSchema } from "./attempt.validation.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

afterEach(() => {
  invalidateAuthUserCache();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

describe("TelemetryDeltaSchema & AutosaveAnswersSchema", () => {
  const attemptId = new mongoose.Types.ObjectId().toString();
  const q1 = new mongoose.Types.ObjectId().toString();
  const q2 = new mongoose.Types.ObjectId().toString();
  const q3 = new mongoose.Types.ObjectId().toString();

  it("validates writingTelemetry deltas and bounds", () => {
    expect(
      TelemetryDeltaSchema.safeParse({
        questionId: q1,
        activeWritingMsDelta: 5000,
        keystrokesDelta: 25,
        blockedPasteCountDelta: 1,
        suspectedInsertCountDelta: 0,
        structuredModeMsDelta: 2000,
      }).success
    ).toBe(true);

    expect(
      TelemetryDeltaSchema.safeParse({
        questionId: q1,
        activeWritingMsDelta: -1,
      }).success
    ).toBe(false);

    expect(
      TelemetryDeltaSchema.safeParse({
        questionId: q1,
        blockedPasteCountDelta: 1001,
      }).success
    ).toBe(false);

    expect(
      AutosaveAnswersSchema.safeParse({
        params: { id: attemptId },
        body: {
          answers: [],
          writingTelemetry: [
            { questionId: q1, activeWritingMsDelta: 1000 },
            { questionId: q2, activeWritingMsDelta: 2000 },
            { questionId: q3, activeWritingMsDelta: 3000 },
          ],
        },
      }).success
    ).toBe(false);
  });
});

describe("autosaveAnswers writingTelemetry pipeline merge", () => {
  it("does NOT early-return when answers is empty but writingTelemetry is non-empty, and merges via $set/$add without $inc", async () => {
    const attemptId = new mongoose.Types.ObjectId().toString();
    const studentId = new mongoose.Types.ObjectId().toString();
    const q1 = new mongoose.Types.ObjectId().toString();
    const expiresAt = new Date(Date.now() + 600_000);

    const updateSpy = vi
      .spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ expiresAt } as never);

    const result = await autosaveAnswers(attemptId, studentId, [], [
      {
        questionId: q1,
        activeWritingMsDelta: 4000,
        keystrokesDelta: 18,
        blockedPasteCountDelta: 1,
        suspectedInsertCountDelta: 1,
        structuredModeMsDelta: 1500,
      },
    ]);

    expect(result.savedCount).toBe(0);
    expect(result.serverRemainingSeconds).toBeGreaterThan(0);
    expect(updateSpy).toHaveBeenCalledTimes(1);

    const [, pipeline, options] = updateSpy.mock.calls[0] as [
      Record<string, unknown>,
      Array<{ $set: Record<string, unknown> }>,
      Record<string, unknown>,
    ];
    expect(options.updatePipeline).toBe(true);
    expect(pipeline[0].$set.answers).toBe("$answers");
    expect(pipeline[0].$set.sameQuestionWordJumps).toBe("$sameQuestionWordJumps");
    expect(pipeline[0].$set.writingTelemetry).toBeDefined();

    const serialized = JSON.stringify(pipeline);
    expect(serialized).not.toContain('"$inc"');
    expect(serialized).toContain('"$add"');
    expect(serialized).toContain('"$concatArrays"');
    expect(serialized).toContain("firstInputAt");
    expect(serialized).toContain("lastInputAt");
  });

  it("merges answers AND telemetry together in a single pipeline update", async () => {
    const attemptId = new mongoose.Types.ObjectId().toString();
    const studentId = new mongoose.Types.ObjectId().toString();
    const q1 = new mongoose.Types.ObjectId().toString();
    const expiresAt = new Date(Date.now() + 600_000);

    const updateSpy = vi
      .spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ expiresAt } as never);

    const result = await autosaveAnswers(
      attemptId,
      studentId,
      [{ questionId: q1, value: "Essay text" }],
      [{ questionId: q1, activeWritingMsDelta: 1000, keystrokesDelta: 10 }]
    );

    expect(result.savedCount).toBe(1);
    const [, pipeline] = updateSpy.mock.calls[0] as [
      unknown,
      Array<{ $set: Record<string, unknown> }>,
    ];
    expect(typeof pipeline[0].$set.answers).toBe("object");
    expect(pipeline[0].$set.writingTelemetry).toBeDefined();
  });

  it("does not touch writingTelemetry in $set when no telemetry is sent", async () => {
    const attemptId = new mongoose.Types.ObjectId().toString();
    const studentId = new mongoose.Types.ObjectId().toString();
    const q1 = new mongoose.Types.ObjectId().toString();

    const updateSpy = vi
      .spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ expiresAt: new Date(Date.now() + 600_000) } as never);

    await autosaveAnswers(attemptId, studentId, [{ questionId: q1, value: "A" }]);
    const [, pipeline] = updateSpy.mock.calls[0] as [
      unknown,
      Array<{ $set: Record<string, unknown> }>,
    ];
    expect("writingTelemetry" in pipeline[0].$set).toBe(false);
  });

  it("enforces atomic submitted and expired guards even for telemetry-only flushes", async () => {
    const attemptId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId().toString();
    const q1 = new mongoose.Types.ObjectId().toString();

    vi.spyOn(AttemptModel, "findOneAndUpdate").mockResolvedValueOnce(null as never);
    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      status: "submitted",
      expiresAt: new Date(Date.now() + 600_000),
    } as never);

    await expect(
      autosaveAnswers(attemptId.toString(), studentId, [], [
        { questionId: q1, activeWritingMsDelta: 1000 },
      ])
    ).rejects.toMatchObject({ errorCode: "EXAM_ALREADY_SUBMITTED" });

    vi.spyOn(AttemptModel, "findOneAndUpdate").mockResolvedValueOnce(null as never);
    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      status: "in_progress",
      expiresAt: new Date(Date.now() - (EXAM_GRACE_PERIOD_SECONDS + 30) * 1000),
    } as never);

    await expect(
      autosaveAnswers(attemptId.toString(), studentId, [], [
        { questionId: q1, activeWritingMsDelta: 1000 },
      ])
    ).rejects.toMatchObject({ errorCode: "EXAM_EXPIRED" });
  });

  it("forwards writingTelemetry from PATCH /api/attempts/:id/answers route", async () => {
    const studentId = new mongoose.Types.ObjectId();
    const attemptId = new mongoose.Types.ObjectId().toString();
    const q1 = new mongoose.Types.ObjectId().toString();
    const user = {
      _id: studentId,
      email: "student@example.com",
      role: "student",
      status: "active",
      tokenVersion: 0,
      activeSessionId: "sess-auto",
    } as unknown as IUser;

    vi.spyOn(UserModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockResolvedValue(user),
    } as never);
    const token = signAccessToken(user, "sess-auto");

    const updateSpy = vi
      .spyOn(AttemptModel, "findOneAndUpdate")
      .mockResolvedValueOnce({ expiresAt: new Date(Date.now() + 600_000) } as never);

    const res = await fetch(`${baseUrl}/api/attempts/${attemptId}/answers`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        answers: [],
        writingTelemetry: [{ questionId: q1, activeWritingMsDelta: 3000 }],
      }),
    });

    expect(res.status).toBe(200);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    const [, pipeline] = updateSpy.mock.calls[0] as [
      unknown,
      Array<{ $set: Record<string, unknown> }>,
    ];
    expect(pipeline[0].$set.writingTelemetry).toBeDefined();
  });
});
