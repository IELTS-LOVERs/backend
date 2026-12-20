import { requireUser } from "../../common/middlewares/auth.middleware.js";
import type { Request, Response } from "express";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as gradingService from "./grading.service.js";
import type {
  CreateGradingClaimBody,
  GradeWritingBody,
  PendingGradingQuery,
  ReleaseGradingClaimParams,
} from "./grading.validation.js";


export async function getPending(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const query = (req.query ?? {}) as unknown as PendingGradingQuery;
  const options: PendingGradingQuery = {
    page: query.page,
    limit: query.limit,
    classId: query.classId,
    examId: query.examId,
    search: query.search,
    suspicious: query.suspicious,
    ...(query.excludeClaimed !== undefined ? { excludeClaimed: query.excludeClaimed } : {}),
  };
  const { items, totalPending } = user.teacherMode
    ? await gradingService.getPendingWritingSubmissions(
        user.id,
        user.role,
        options,
        user.teacherMode
      )
    : await gradingService.getPendingWritingSubmissions(user.id, user.role, options);
  sendSuccess(res, items, 200, { totalPending });
}

export async function getPendingSpeaking(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const query = (req.query ?? {}) as unknown as PendingGradingQuery;
  const options: PendingGradingQuery = {
    page: query.page,
    limit: query.limit,
    classId: query.classId,
    examId: query.examId,
    search: query.search,
    suspicious: query.suspicious,
    ...(query.excludeClaimed !== undefined ? { excludeClaimed: query.excludeClaimed } : {}),
  };
  const { items, totalPending } = user.teacherMode
    ? await gradingService.getPendingSpeakingSubmissions(
        user.id,
        user.role,
        options,
        user.teacherMode
      )
    : await gradingService.getPendingSpeakingSubmissions(user.id, user.role, options);
  sendSuccess(res, items, 200, { totalPending });
}

export async function getSpeakingForGrading(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const id = req.params.id as string;
  const result = user.teacherMode
    ? await gradingService.getSpeakingAttemptForGrading(
        id,
        user.id,
        user.role,
        user.teacherMode
      )
    : await gradingService.getSpeakingAttemptForGrading(id, user.id, user.role);
  sendSuccess(res, result);
}

export async function getForGrading(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const id = req.params.id as string;
  const result = user.teacherMode
    ? await gradingService.getAttemptForGrading(id, user.id, user.role, user.teacherMode)
    : await gradingService.getAttemptForGrading(id, user.id, user.role);
  sendSuccess(res, result);
}

export async function gradeWriting(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const body = req.body as GradeWritingBody;
  const result = user.teacherMode
    ? await gradingService.gradeWriting(body, user.id, user.role, user.teacherMode)
    : await gradingService.gradeWriting(body, user.id, user.role);
  sendSuccess(res, result, 201);
}

export async function acquireClaim(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const body = req.body as CreateGradingClaimBody;
  const result = await gradingService.acquireOrRefreshClaim(body.attemptId, body.kind, {
    ...(body.forceTakeOver ? { forceTakeOver: true } : {}),
    id: user.id,
    role: user.role,
    teacherMode: user.teacherMode,
  });
  sendSuccess(res, result);
}

export async function releaseClaim(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const { attemptId, kind } = req.params as unknown as ReleaseGradingClaimParams;
  const result = await gradingService.releaseClaim(attemptId, kind, {
    id: user.id,
    role: user.role,
  });
  sendSuccess(res, result);
}
