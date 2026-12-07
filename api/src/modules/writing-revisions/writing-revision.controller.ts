import type { Request, Response } from "express";
import { requireUser } from "../../common/middlewares/auth.middleware.js";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as writingRevisionService from "./writing-revision.service.js";
import type {
  GetWritingRevisionsParams,
  ImportAiSuggestionsBody,
  ImportAiSuggestionsParams,
  ResolveWritingSuggestionBody,
  ResolveWritingSuggestionParams,
  UpdateWritingRevisionBody,
  UpdateWritingRevisionParams,
} from "./writing-revision.validation.js";

export async function getRevisions(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const { attemptId } = req.params as unknown as GetWritingRevisionsParams;
  const result = await writingRevisionService.getWritingRevisions(attemptId, {
    id: user.id,
    role: user.role,
    teacherMode: user.teacherMode,
  });
  sendSuccess(res, result);
}

export async function updateRevision(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const { attemptId, task } = req.params as unknown as UpdateWritingRevisionParams;
  const body = req.body as UpdateWritingRevisionBody;
  const result = await writingRevisionService.updateWritingRevision(
    attemptId,
    task as 1 | 2,
    body,
    {
      id: user.id,
      role: user.role,
      teacherMode: user.teacherMode,
    }
  );
  sendSuccess(res, result);
}

export async function resolveSuggestion(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const { attemptId, task } = req.params as unknown as ResolveWritingSuggestionParams;
  const body = req.body as ResolveWritingSuggestionBody;
  const result = await writingRevisionService.resolveWritingSuggestion(
    attemptId,
    task as 1 | 2,
    body,
    {
      id: user.id,
      role: user.role,
      teacherMode: user.teacherMode,
    }
  );
  sendSuccess(res, result);
}

export async function importAi(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const { attemptId, task } = req.params as unknown as ImportAiSuggestionsParams;
  const body = (req.body ?? {}) as ImportAiSuggestionsBody;
  const result = await writingRevisionService.importAiSuggestions(
    attemptId,
    task as 1 | 2,
    body,
    {
      id: user.id,
      role: user.role,
      teacherMode: user.teacherMode,
    }
  );
  sendSuccess(res, result);
}
