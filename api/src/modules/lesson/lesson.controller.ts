import type { Request, Response } from "express";
import { requireUser } from "../../common/middlewares/auth.middleware.js";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as lessonService from "./lesson.service.js";
import type {
  CheckAttemptLessonBody,
  CheckWarmupLessonBody,
  UpdateLessonProgressBody,
} from "./lesson.validation.js";

export async function getPreLesson(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const examId = req.params.examId as string;
  const data = await lessonService.getPreLesson(examId, {
    id: user.id,
    role: user.role,
    accountTier: user.accountTier,
    proExpiresAt: user.proExpiresAt,
    proTrialEndsAt: user.proTrialEndsAt,
  });
  sendSuccess(res, data);
}

export async function checkWarmup(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const examId = req.params.examId as string;
  const data = await lessonService.checkWarmupLesson(
    examId,
    {
      id: user.id,
      role: user.role,
      accountTier: user.accountTier,
      proExpiresAt: user.proExpiresAt,
      proTrialEndsAt: user.proTrialEndsAt,
    },
    req.body as CheckWarmupLessonBody
  );
  sendSuccess(res, data);
}

export async function getAttemptLesson(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const attemptId = req.params.id as string;
  const data = await lessonService.getAttemptLesson(attemptId, {
    id: user.id,
    role: user.role,
    accountTier: user.accountTier,
    proExpiresAt: user.proExpiresAt,
    proTrialEndsAt: user.proTrialEndsAt,
    teacherMode: user.teacherMode,
  });
  sendSuccess(res, data);
}

export async function updateProgress(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const attemptId = req.params.id as string;
  const data = await lessonService.updateAttemptLessonProgress(
    attemptId,
    {
      id: user.id,
      role: user.role,
      accountTier: user.accountTier,
      proExpiresAt: user.proExpiresAt,
      proTrialEndsAt: user.proTrialEndsAt,
    },
    req.body as UpdateLessonProgressBody
  );
  sendSuccess(res, data);
}

export async function checkAttemptLesson(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const attemptId = req.params.id as string;
  const data = await lessonService.checkAttemptLesson(
    attemptId,
    {
      id: user.id,
      role: user.role,
      accountTier: user.accountTier,
      proExpiresAt: user.proExpiresAt,
      proTrialEndsAt: user.proTrialEndsAt,
    },
    req.body as CheckAttemptLessonBody
  );
  sendSuccess(res, data);
}
