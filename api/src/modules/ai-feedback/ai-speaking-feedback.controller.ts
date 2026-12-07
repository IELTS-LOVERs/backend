import type { Request, Response } from "express";
import { requireUser } from "../../common/middlewares/auth.middleware.js";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as aiSpeakingFeedbackService from "./ai-speaking-feedback.service.js";
import type {
  GetSpeakingFeedbackParams,
  RequestSpeakingFeedbackBody,
} from "./ai-speaking-feedback.service.js";

export async function requestFeedback(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const { attemptId, force } = req.body as RequestSpeakingFeedbackBody;
  const result = await aiSpeakingFeedbackService.requestSpeakingFeedback(
    { attemptId, force },
    {
      id: user.id,
      role: user.role,
      teacherMode: user.teacherMode,
    }
  );
  sendSuccess(res, result, 202);
}

export async function getFeedback(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const { attemptId } = req.params as unknown as GetSpeakingFeedbackParams;
  const result = await aiSpeakingFeedbackService.getSpeakingFeedback(attemptId, {
    id: user.id,
    role: user.role,
    teacherMode: user.teacherMode,
  });
  sendSuccess(res, result);
}
