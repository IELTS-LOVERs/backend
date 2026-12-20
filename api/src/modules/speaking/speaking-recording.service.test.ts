import type { Server } from "node:http";
import { Readable } from "node:stream";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../app.js";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { env } from "../../config/env.js";
import { minioClient, minioPresignClient } from "../../config/minio.js";
import * as graderScopeUtil from "../../common/utils/grader-scope.util.js";
import { AttemptModel } from "../attempts/attempt.model.js";
import { signAccessToken } from "../auth/auth.service.js";
import { TeacherGradingRequestModel } from "../billing/teacher-grading-request.model.js";
import { ExamModel } from "../exams/exam.model.js";
import { MediaModel } from "../media/media.model.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { SpeakingRecordingModel } from "./speaking-recording.model.js";
import {
  confirmSpeakingRecording,
  listAttemptRecordings,
  presignSpeakingRecording,
  selectSpeakingRecording,
} from "./speaking-recording.service.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

beforeEach(() => {
  invalidateAuthUserCache();
});

afterEach(() => {
  invalidateAuthUserCache();
  vi.restoreAllMocks();
});

function mockAuthUser(
  role: "student" | "teacher" | "admin",
  id: mongoose.Types.ObjectId = new mongoose.Types.ObjectId()
) {
  const sessionId = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: `${role}@example.com`,
    role,
    status: "active",
    tokenVersion: 0,
    activeSessionId: sessionId,
  } as unknown as IUser;

  vi.spyOn(UserModel, "findById").mockReturnValue({
    select: vi.fn().mockResolvedValue(user),
  } as never);

  return { user, token: signAccessToken(user, sessionId) };
}

function makeSpeakingExam(
  examId: mongoose.Types.ObjectId,
  sectionId: mongoose.Types.ObjectId,
  speakingQId: mongoose.Types.ObjectId,
  readingQId: mongoose.Types.ObjectId,
  kind: "mock" | "practice" = "practice"
) {
  return {
    _id: examId,
    kind,
    sections: [
      {
        _id: sectionId,
        skill: "speaking",
        part: 1,
        questionGroups: [
          {
            groupType: "speaking_part_1",
            questions: [{ _id: speakingQId, questionNumber: 1, prompt: "Tell me about your hometown." }],
          },
        ],
      },
      {
        _id: new mongoose.Types.ObjectId(),
        skill: "reading",
        part: 1,
        questionGroups: [
          {
            groupType: "short_answer",
            questions: [{ _id: readingQId, questionNumber: 1, prompt: "Reading Q1" }],
          },
        ],
      },
    ],
  };
}

describe("SpeakingRecordingModel schema & indexes", () => {
  it("defines partial unique index for selected recording per attempt + question", () => {
    const indexes = SpeakingRecordingModel.schema.indexes();
    const selectedIdx = indexes.find(
      ([fields]) =>
        fields.attemptId === 1 && fields.questionId === 1 && fields.isSelected === 1
    );
    expect(selectedIdx).toBeDefined();
    expect(selectedIdx?.[1]).toMatchObject({
      unique: true,
      partialFilterExpression: { isSelected: true },
    });
  });
});

describe("SpeakingRecording lifecycle service", () => {
  const studentId = new mongoose.Types.ObjectId();
  const attemptId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();
  const sectionId = new mongoose.Types.ObjectId();
  const speakingQId = new mongoose.Types.ObjectId();
  const readingQId = new mongoose.Types.ObjectId();

  it("presign rejects non-speaking question with 400 RECORDING_INVALID", async () => {
    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      examId,
      examKind: "practice",
      status: "in_progress",
      expiresAt: new Date(Date.now() + 60_000),
      answers: [],
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce(
          makeSpeakingExam(examId, sectionId, speakingQId, readingQId, "practice")
        ),
      }),
    } as never);

    await expect(
      presignSpeakingRecording(attemptId.toString(), studentId.toString(), {
        questionId: readingQId.toString(),
        mimeType: "audio/webm",
        size: 4096,
        durationMs: 5000,
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      errorCode: "RECORDING_INVALID",
    });
  });

  it("presign rejects mock retake with 409 RECORDING_INVALID if question already answered or uploaded", async () => {
    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      examId,
      examKind: "mock",
      status: "in_progress",
      expiresAt: new Date(Date.now() + 60_000),
      answers: [{ questionId: speakingQId, value: new mongoose.Types.ObjectId().toString() }],
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce(
          makeSpeakingExam(examId, sectionId, speakingQId, readingQId, "mock")
        ),
      }),
    } as never);

    await expect(
      presignSpeakingRecording(attemptId.toString(), studentId.toString(), {
        questionId: speakingQId.toString(),
        mimeType: "audio/webm",
        size: 4096,
        durationMs: 5000,
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      errorCode: "RECORDING_INVALID",
    });
  });

  it("presign rejects mock retake with 409 RECORDING_INVALID when an active recent pending recording exists", async () => {
    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      examId,
      examKind: "mock",
      status: "in_progress",
      expiresAt: new Date(Date.now() + 60_000),
      answers: [],
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce(
          makeSpeakingExam(examId, sectionId, speakingQId, readingQId, "mock")
        ),
      }),
    } as never);
    const existsSpy = vi
      .spyOn(SpeakingRecordingModel, "exists")
      .mockResolvedValueOnce({ _id: new mongoose.Types.ObjectId() });

    await expect(
      presignSpeakingRecording(attemptId.toString(), studentId.toString(), {
        questionId: speakingQId.toString(),
        mimeType: "audio/webm",
        size: 4096,
        durationMs: 5000,
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      errorCode: "RECORDING_INVALID",
    });

    const queryStr = JSON.stringify(existsSpy.mock.calls[0]?.[0]);
    expect(queryStr).toContain("pending");
    expect(queryStr).toContain("presignedAt");
  });

  it("confirm on mock does not unselect prior isSelected and translates duplicate key 11000 into 409 RECORDING_INVALID", async () => {
    const recId = new mongoose.Types.ObjectId();
    const mediaId = new mongoose.Types.ObjectId();
    const key = `recordings/${studentId}/${attemptId}/${speakingQId}/race.webm`;

    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      examId,
      examKind: "mock",
      status: "in_progress",
      expiresAt: new Date(Date.now() + 60_000),
    } as never);
    vi.spyOn(SpeakingRecordingModel, "findOne").mockResolvedValueOnce({
      _id: recId,
      attemptId,
      studentId,
      questionId: speakingQId,
      mediaId,
      mimeType: "audio/webm",
      status: "pending",
      presignedAt: new Date(),
      save: vi.fn().mockRejectedValueOnce({ code: 11000 }),
    } as never);
    vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValueOnce(null);
    const updateManySpy = vi.spyOn(SpeakingRecordingModel, "updateMany");
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      key,
      mimeType: "audio/webm",
      type: "audio",
      save: vi.fn().mockResolvedValueOnce(undefined),
    } as never);
    vi.spyOn(minioClient, "statObject").mockResolvedValueOnce({
      size: 4096,
      metaData: { "content-type": "audio/webm" },
    } as never);
    vi.spyOn(minioClient, "getPartialObject").mockResolvedValueOnce(
      Readable.from([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00])]) as never
    );

    await expect(
      confirmSpeakingRecording(attemptId.toString(), recId.toString(), studentId.toString(), {})
    ).rejects.toMatchObject({
      statusCode: 409,
      errorCode: "RECORDING_INVALID",
    });
    expect(updateManySpy).not.toHaveBeenCalled();
  });

  it("presign normalizes audio/x-m4a -> audio/mp4, increments take on practice, and builds recordings/ key", async () => {
    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      examId,
      examKind: "practice",
      status: "in_progress",
      expiresAt: new Date(Date.now() + 60_000),
      answers: [],
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce(
          makeSpeakingExam(examId, sectionId, speakingQId, readingQId, "practice")
        ),
      }),
    } as never);
    vi.spyOn(SpeakingRecordingModel, "findOne").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({ take: 2 }),
        }),
      }),
    } as never);

    const mediaId = new mongoose.Types.ObjectId();
    const recId = new mongoose.Types.ObjectId();
    const mediaCreate = vi.spyOn(MediaModel, "create").mockResolvedValueOnce({
      _id: mediaId,
    } as never);
    const recCreate = vi.spyOn(SpeakingRecordingModel, "create").mockResolvedValueOnce({
      _id: recId,
      take: 3,
    } as never);
    vi.spyOn(minioPresignClient, "presignedPutObject").mockResolvedValueOnce(
      "https://minio.local/put-url"
    );

    const res = await presignSpeakingRecording(attemptId.toString(), studentId.toString(), {
      questionId: speakingQId.toString(),
      mimeType: "audio/x-m4a",
      size: 12_000,
      durationMs: 15_000,
    });

    expect(res).toEqual({
      recordingId: recId.toString(),
      mediaId: mediaId.toString(),
      uploadUrl: "https://minio.local/put-url",
      expiresIn: 900,
    });
    expect(mediaCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        mimeType: "audio/mp4",
        type: "audio",
        status: "pending",
        key: expect.stringMatching(
          new RegExp(`^recordings/${studentId}/${attemptId}/${speakingQId}/.*\\.mp4$`)
        ),
      })
    );
    expect(recCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 3,
        part: 1,
        mimeType: "audio/mp4",
        status: "pending",
        isSelected: false,
      })
    );
  });

  it("confirm rejects spoofed magic bytes with 400 MEDIA_INVALID_FILE and removes S3 object", async () => {
    const recId = new mongoose.Types.ObjectId();
    const mediaId = new mongoose.Types.ObjectId();
    const key = `recordings/${studentId}/${attemptId}/${speakingQId}/abc.webm`;

    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      examId,
      examKind: "mock",
      status: "in_progress",
      expiresAt: new Date(Date.now() + 60_000),
    } as never);
    vi.spyOn(SpeakingRecordingModel, "findOne").mockResolvedValueOnce({
      _id: recId,
      attemptId,
      studentId,
      questionId: speakingQId,
      mediaId,
      mimeType: "audio/webm",
      status: "pending",
      presignedAt: new Date(),
    } as never);
    vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce({
      _id: mediaId,
      key,
      mimeType: "audio/webm",
      type: "audio",
    } as never);
    vi.spyOn(minioClient, "statObject").mockResolvedValueOnce({
      size: 4096,
      metaData: { "content-type": "audio/webm" },
    } as never);
    vi.spyOn(minioClient, "getPartialObject").mockResolvedValueOnce(
      Readable.from([Buffer.from("MZ\x90\x00\x03\x00\x00\x00")]) as never
    );
    const removeSpy = vi
      .spyOn(minioClient, "removeObject")
      .mockResolvedValueOnce(undefined as never);

    await expect(
      confirmSpeakingRecording(attemptId.toString(), recId.toString(), studentId.toString(), {})
    ).rejects.toMatchObject({
      statusCode: 400,
      errorCode: "MEDIA_INVALID_FILE",
    });
    expect(removeSpy).toHaveBeenCalledWith(env.MINIO_BUCKET, key);
  });

  it("confirm allows 10-minute late-confirm grace window after submit and updates empty resultDetails", async () => {
    const recId = new mongoose.Types.ObjectId();
    const mediaId = new mongoose.Types.ObjectId();
    const submittedAt = new Date(Date.now() - 4 * 60 * 1000); // 4 mins ago
    const presignedAt = new Date(submittedAt.getTime() - 30 * 1000); // presigned before submit
    const key = `recordings/${studentId}/${attemptId}/${speakingQId}/late.webm`;

    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      examId,
      examKind: "mock",
      status: "submitted",
      submittedAt,
    } as never);

    const recDoc = {
      _id: recId,
      attemptId,
      studentId,
      examId,
      sectionId,
      questionId: speakingQId,
      part: 1,
      take: 1,
      isSelected: false,
      mediaId,
      mimeType: "audio/webm",
      durationMs: 0,
      speechActivity: [],
      status: "pending",
      presignedAt,
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(SpeakingRecordingModel, "findOne").mockResolvedValueOnce(recDoc as never);
    vi.spyOn(SpeakingRecordingModel, "exists").mockResolvedValueOnce(null);
    vi.spyOn(SpeakingRecordingModel, "updateMany").mockResolvedValueOnce({} as never);

    const mediaDoc = {
      _id: mediaId,
      key,
      mimeType: "audio/webm",
      type: "audio",
      size: 1000,
      status: "pending",
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(MediaModel, "findById").mockResolvedValueOnce(mediaDoc as never);
    vi.spyOn(minioClient, "statObject").mockResolvedValueOnce({
      size: 8192,
      metaData: { "content-type": "audio/webm" },
    } as never);
    vi.spyOn(minioClient, "getPartialObject").mockResolvedValueOnce(
      Readable.from([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00])]) as never
    );

    const attemptUpdateSpy = vi
      .spyOn(AttemptModel, "updateOne")
      .mockResolvedValue({ matchedCount: 1, modifiedCount: 1 } as never);

    const res = await confirmSpeakingRecording(
      attemptId.toString(),
      recId.toString(),
      studentId.toString(),
      {
        durationMs: 12500,
        speechActivity: [{ start: 0.5, end: 11.2 }],
      }
    );

    expect(res.answerSaved).toBe(true);
    expect(recDoc.status).toBe("uploaded");
    expect(recDoc.isSelected).toBe(true);
    expect(recDoc.durationMs).toBe(12500);
    expect(mediaDoc.status).toBe("confirmed");
    // Must sync Attempt.answers and update empty resultDetails entry
    expect(attemptUpdateSpy).toHaveBeenCalledTimes(2);
    const resultDetailsCall = attemptUpdateSpy.mock.calls[1];
    expect(JSON.stringify(resultDetailsCall[0])).toContain("resultDetails");
    expect(JSON.stringify(resultDetailsCall[1])).toContain(mediaId.toString());
  });

  it("confirm rejects late-confirm outside 10-minute grace window with 409 RECORDING_INVALID", async () => {
    const recId = new mongoose.Types.ObjectId();
    const submittedAt = new Date(Date.now() - 12 * 60 * 1000); // 12 mins ago
    const presignedAt = new Date(submittedAt.getTime() - 10_000);

    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      examId,
      examKind: "mock",
      status: "submitted",
      submittedAt,
    } as never);
    vi.spyOn(SpeakingRecordingModel, "findOne").mockResolvedValueOnce({
      _id: recId,
      attemptId,
      studentId,
      questionId: speakingQId,
      status: "pending",
      presignedAt,
    } as never);

    await expect(
      confirmSpeakingRecording(attemptId.toString(), recId.toString(), studentId.toString(), {})
    ).rejects.toMatchObject({
      statusCode: 409,
      errorCode: "RECORDING_INVALID",
    });
  });

  it("select switches isSelected atomically on practice in_progress and rejects mock with 403", async () => {
    const recId = new mongoose.Types.ObjectId();
    const mediaId = new mongoose.Types.ObjectId();

    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      examKind: "mock",
      status: "in_progress",
    } as never);

    await expect(
      selectSpeakingRecording(attemptId.toString(), recId.toString(), studentId.toString())
    ).rejects.toMatchObject({ statusCode: 403 });

    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId,
      examKind: "practice",
      status: "in_progress",
    } as never);
    vi.spyOn(SpeakingRecordingModel, "findOne").mockResolvedValueOnce({
      _id: recId,
      attemptId,
      studentId,
      questionId: speakingQId,
      mediaId,
      status: "uploaded",
    } as never);
    const unselectSpy = vi
      .spyOn(SpeakingRecordingModel, "updateMany")
      .mockResolvedValueOnce({} as never);
    vi.spyOn(SpeakingRecordingModel, "findOneAndUpdate").mockResolvedValueOnce({
      _id: recId,
      attemptId,
      questionId: speakingQId,
      mediaId,
      part: 1,
      take: 1,
      durationMs: 9000,
      isSelected: true,
      status: "uploaded",
    } as never);
    vi.spyOn(AttemptModel, "updateOne").mockResolvedValue({ matchedCount: 1 } as never);

    const selected = await selectSpeakingRecording(
      attemptId.toString(),
      recId.toString(),
      studentId.toString()
    );
    expect(unselectSpy).toHaveBeenCalledWith(
      { attemptId, questionId: speakingQId, isSelected: true, _id: { $ne: recId } },
      { $set: { isSelected: false } }
    );
    expect(selected.recording.isSelected).toBe(true);
  });

  it("listAttemptRecordings throws 403 SCORE_HIDDEN for student when showScoreAfterSubmit is false, and returns presigned URLs when visible", async () => {
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce({
        _id: attemptId,
        studentId,
        status: "submitted",
        assignmentId: { _id: new mongoose.Types.ObjectId(), showScoreAfterSubmit: false },
      }),
    } as never);

    await expect(
      listAttemptRecordings(attemptId.toString(), { id: studentId.toString(), role: "student" })
    ).rejects.toMatchObject({
      statusCode: 403,
      errorCode: "SCORE_HIDDEN",
    });

    const mediaId = new mongoose.Types.ObjectId();
    const recId = new mongoose.Types.ObjectId();
    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce({
        _id: attemptId,
        studentId,
        status: "submitted",
        assignmentId: { _id: new mongoose.Types.ObjectId(), showScoreAfterSubmit: true },
      }),
    } as never);
    vi.spyOn(SpeakingRecordingModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          {
            _id: recId,
            questionId: speakingQId,
            part: 1,
            take: 1,
            durationMs: 12000,
            isSelected: true,
            status: "uploaded",
            mediaId,
          },
        ]),
      }),
    } as never);
    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          { _id: mediaId, key: `recordings/${studentId}/${attemptId}/${speakingQId}/1.webm` },
        ]),
      }),
    } as never);
    vi.spyOn(minioPresignClient, "presignedGetObject").mockResolvedValueOnce(
      "https://minio.local/play.webm"
    );

    const list = await listAttemptRecordings(attemptId.toString(), {
      id: studentId.toString(),
      role: "student",
    });
    expect(list.items).toEqual([
      expect.objectContaining({
        id: recId.toString(),
        questionId: speakingQId.toString(),
        part: 1,
        take: 1,
        durationMs: 12000,
        isSelected: true,
        status: "uploaded",
        url: "https://minio.local/play.webm",
      }),
    ]);
  });

  it("HTTP routes under /api/attempts/:id/recordings require auth and wire presign", async () => {
    const { user: student, token } = mockAuthUser("student", studentId);
    vi.spyOn(AttemptModel, "findById").mockResolvedValueOnce({
      _id: attemptId,
      studentId: student._id,
      examId,
      examKind: "practice",
      status: "in_progress",
      expiresAt: new Date(Date.now() + 60_000),
      answers: [],
    } as never);
    vi.spyOn(ExamModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce(
          makeSpeakingExam(examId, sectionId, speakingQId, readingQId, "practice")
        ),
      }),
    } as never);
    vi.spyOn(SpeakingRecordingModel, "findOne").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce(null),
        }),
      }),
    } as never);
    vi.spyOn(MediaModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    vi.spyOn(SpeakingRecordingModel, "create").mockResolvedValueOnce({
      _id: new mongoose.Types.ObjectId(),
    } as never);
    vi.spyOn(minioPresignClient, "presignedPutObject").mockResolvedValueOnce(
      "https://minio.local/put"
    );

    const res = await fetch(`${baseUrl}/api/attempts/${attemptId}/recordings/presign`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        questionId: speakingQId.toString(),
        mimeType: "audio/webm",
        size: 1024,
        durationMs: 3000,
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: { uploadUrl: string } };
    expect(body.success).toBe(true);
    expect(body.data.uploadUrl).toBe("https://minio.local/put");
  });

  it("listAttemptRecordings blocks writing-only paid-request grader via skill-scope short-circuit and queries { attemptId, skill: 'speaking' } for speaking-enabled grader", async () => {
    const graderId = new mongoose.Types.ObjectId();
    vi.spyOn(AttemptModel, "findById").mockReturnValue({
      populate: vi.fn().mockResolvedValue({
        _id: attemptId,
        studentId,
        examId: { _id: examId, createdBy: new mongoose.Types.ObjectId() },
        assignmentId: null,
        status: "submitted",
        skills: ["writing", "speaking"],
      }),
    } as never);
    const scopeSpy = vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValue({
      mode: "grader",
      studentIds: [],
      classIds: [],
      canGradeWriting: true,
      canGradeSpeaking: false,
      canGradePaidRequests: true,
    });
    const reqFindSpy = vi
      .spyOn(TeacherGradingRequestModel, "findOne")
      .mockReturnValue({
        select: vi.fn().mockReturnValue({
          lean: vi.fn().mockResolvedValue(null),
        }),
      } as never);

    await expect(
      listAttemptRecordings(attemptId.toString(), {
        id: graderId.toString(),
        role: "teacher",
        teacherMode: "grader",
      })
    ).rejects.toMatchObject({ statusCode: 403, errorCode: "FORBIDDEN" });

    expect(reqFindSpy).not.toHaveBeenCalled();

    scopeSpy.mockResolvedValue({
      mode: "grader",
      studentIds: [],
      classIds: [],
      canGradeWriting: false,
      canGradeSpeaking: true,
      canGradePaidRequests: true,
    });

    await expect(
      listAttemptRecordings(attemptId.toString(), {
        id: graderId.toString(),
        role: "teacher",
        teacherMode: "grader",
      })
    ).rejects.toMatchObject({ statusCode: 403, errorCode: "FORBIDDEN" });

    expect(reqFindSpy).toHaveBeenCalledWith(
      expect.objectContaining({ attemptId, skill: "speaking" })
    );
  });

  it("BILL-LMS-03: allows paid-request grader to list recordings when TeacherGradingRequest is completed by that teacher", async () => {
    const teacherId = new mongoose.Types.ObjectId();
    const mediaId = new mongoose.Types.ObjectId();
    const recId = new mongoose.Types.ObjectId();

    vi.spyOn(AttemptModel, "findById").mockReturnValueOnce({
      populate: vi.fn().mockResolvedValueOnce({
        _id: attemptId,
        studentId,
        examId: { _id: examId, createdBy: new mongoose.Types.ObjectId() },
        assignmentId: null,
        status: "submitted",
        skills: ["speaking"],
      }),
    } as never);
    vi.spyOn(graderScopeUtil, "resolveGraderScope").mockResolvedValue({
      mode: "grader",
      studentIds: [],
      classIds: [],
      canGradeWriting: false,
      canGradeSpeaking: true,
      canGradePaidRequests: true,
    });
    const reqFindSpy = vi
      .spyOn(TeacherGradingRequestModel, "findOne")
      .mockReturnValueOnce({
        select: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce({
            skill: "speaking",
            status: "completed",
            completedBy: teacherId,
          }),
        }),
      } as never);
    vi.spyOn(SpeakingRecordingModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          {
            _id: recId,
            questionId: speakingQId,
            part: 1,
            take: 1,
            durationMs: 12000,
            isSelected: true,
            status: "uploaded",
            mediaId,
          },
        ]),
      }),
    } as never);
    vi.spyOn(MediaModel, "find").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          { _id: mediaId, key: `recordings/${studentId}/${attemptId}/${speakingQId}/completed-1.webm` },
        ]),
      }),
    } as never);
    vi.spyOn(minioPresignClient, "presignedGetObject").mockResolvedValueOnce(
      "https://minio.local/completed-play.webm"
    );

    const list = await listAttemptRecordings(attemptId.toString(), {
      id: teacherId.toString(),
      role: "teacher",
      teacherMode: "grader",
    });

    expect(reqFindSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        attemptId,
        skill: "speaking",
        $or: expect.arrayContaining([
          expect.objectContaining({ status: "completed", completedBy: teacherId }),
        ]),
      })
    );
    expect(list.items).toEqual([
      expect.objectContaining({
        id: recId.toString(),
        url: "https://minio.local/completed-play.webm",
      }),
    ]);
  });
});
