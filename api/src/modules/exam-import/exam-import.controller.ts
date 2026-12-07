import type { Request, Response } from "express";
import { requireUser } from "../../common/middlewares/auth.middleware.js";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as examImportService from "./exam-import.service.js";
import type {
  CommitExamImportBody,
  CreateExamImportBody,
  ExamImportIdParam,
  ListExamImportsQuery,
  PatchExamImportDraftBody,
} from "./exam-import.validation.js";

export async function createImport(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const result = await examImportService.createExamImportJob(
    req.body as CreateExamImportBody,
    {
      id: user.id,
      role: user.role,
      teacherMode: user.teacherMode,
    }
  );
  sendSuccess(res, result, 202);
}

export async function listImports(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const result = await examImportService.listExamImportJobs(
    req.query as unknown as ListExamImportsQuery,
    {
      id: user.id,
      role: user.role,
      teacherMode: user.teacherMode,
    }
  );
  sendSuccess(res, result);
}

export async function getImport(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const { id } = req.params as unknown as ExamImportIdParam;
  const result = await examImportService.getExamImportJobById(id, {
    id: user.id,
    role: user.role,
    teacherMode: user.teacherMode,
  });
  sendSuccess(res, result);
}

export async function patchDraft(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const { id } = req.params as unknown as ExamImportIdParam;
  const result = await examImportService.patchExamImportDraft(
    id,
    req.body as PatchExamImportDraftBody,
    {
      id: user.id,
      role: user.role,
      teacherMode: user.teacherMode,
    }
  );
  sendSuccess(res, result);
}

export async function commitImport(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const { id } = req.params as unknown as ExamImportIdParam;
  const result = await examImportService.commitExamImportJob(
    id,
    (req.body ?? {}) as CommitExamImportBody,
    {
      id: user.id,
      role: user.role,
      teacherMode: user.teacherMode,
    }
  );
  sendSuccess(res, result, 201);
}

export async function retryImport(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const { id } = req.params as unknown as ExamImportIdParam;
  const result = await examImportService.retryExamImportJob(id, {
    id: user.id,
    role: user.role,
    teacherMode: user.teacherMode,
  });
  sendSuccess(res, result, 202);
}

export async function deleteImport(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const { id } = req.params as unknown as ExamImportIdParam;
  const result = await examImportService.deleteExamImportJob(id, {
    id: user.id,
    role: user.role,
    teacherMode: user.teacherMode,
  });
  sendSuccess(res, result);
}
