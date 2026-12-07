import type { Request, Response } from "express";
import { requireUser } from "../../common/middlewares/auth.middleware.js";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as aiWritingFeedbackService from "./ai-writing-feedback.service.js";
import type {
  GetWritingFeedbackParams,
  RequestWritingFeedbackBody,
} from "./ai-writing-feedback.validation.js";

export async function requestFeedback(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const { attemptId } = req.body as RequestWritingFeedbackBody;
  const result = await aiWritingFeedbackService.requestWritingFeedback(attemptId, {
    id: user.id,
    role: user.role,
    teacherMode: user.teacherMode,
  });
  sendSuccess(res, result, 202);
}

export async function getFeedback(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const { attemptId } = req.params as unknown as GetWritingFeedbackParams;
  const result = await aiWritingFeedbackService.getWritingFeedback(attemptId, {
    id: user.id,
    role: user.role,
    teacherMode: user.teacherMode,
  });
  sendSuccess(res, result);
}
