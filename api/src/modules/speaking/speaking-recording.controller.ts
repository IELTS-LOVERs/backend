import type { Request, Response } from "express";
import { requireUser } from "../../common/middlewares/auth.middleware.js";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as recordingService from "./speaking-recording.service.js";
import type {
  ConfirmSpeakingRecordingInput,
  PresignSpeakingRecordingInput,
} from "./speaking-recording.service.js";

export async function presign(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const attemptId = req.params.id as string;
  const body = req.body as PresignSpeakingRecordingInput;
  const result = await recordingService.presignSpeakingRecording(
    attemptId,
    user.id,
    body
  );
  sendSuccess(res, result);
}

export async function confirm(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const attemptId = req.params.id as string;
  const recordingId = req.params.recordingId as string;
  const body = (req.body ?? {}) as ConfirmSpeakingRecordingInput;
  const result = await recordingService.confirmSpeakingRecording(
    attemptId,
    recordingId,
    user.id,
    body
  );
  sendSuccess(res, result);
}

export async function select(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const attemptId = req.params.id as string;
  const recordingId = req.params.recordingId as string;
  const result = await recordingService.selectSpeakingRecording(
    attemptId,
    recordingId,
    user.id
  );
  sendSuccess(res, result);
}

export async function list(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const attemptId = req.params.id as string;
  const result = await recordingService.listAttemptRecordings(attemptId, {
    id: user.id,
    role: user.role,
    teacherMode: user.teacherMode,
  });
  sendSuccess(res, result);
}
