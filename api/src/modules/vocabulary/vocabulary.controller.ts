import type { Request, Response } from "express";
import { requireUser } from "../../common/middlewares/auth.middleware.js";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as vocabularyService from "./vocabulary.service.js";
import type {
  BulkSaveVocabularyBody,
  ExistsVocabularyQuery,
  ListVocabularyQuery,
  ReviewQueueQuery,
  ReviewVocabularyBody,
  SaveVocabularyBody,
  UpdateVocabularyBody,
} from "./vocabulary.validation.js";

export async function saveVocabulary(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const result = await vocabularyService.saveVocabulary(
    { id: user.id, role: user.role },
    req.body as SaveVocabularyBody
  );
  sendSuccess(res, result, result.created ? 201 : 200);
}

export async function bulkSaveVocabulary(
  req: Request,
  res: Response
): Promise<void> {
  const user = requireUser(req);
  const result = await vocabularyService.bulkSaveVocabulary(
    { id: user.id, role: user.role },
    req.body as BulkSaveVocabularyBody
  );
  sendSuccess(res, result);
}

export async function listVocabulary(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const result = await vocabularyService.listVocabulary(
    user.id,
    req.query as unknown as ListVocabularyQuery
  );
  sendSuccess(res, result);
}

export async function getVocabularyStats(
  req: Request,
  res: Response
): Promise<void> {
  const user = requireUser(req);
  const result = await vocabularyService.getVocabularyStats(user.id);
  sendSuccess(res, result);
}

export async function getVocabularyTags(
  req: Request,
  res: Response
): Promise<void> {
  const user = requireUser(req);
  const result = await vocabularyService.getVocabularyTags(user.id);
  sendSuccess(res, result);
}

export async function checkVocabularyExists(
  req: Request,
  res: Response
): Promise<void> {
  const user = requireUser(req);
  const result = await vocabularyService.checkVocabularyExists(
    user.id,
    req.query as unknown as ExistsVocabularyQuery
  );
  sendSuccess(res, result);
}

export async function getReviewQueue(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const result = await vocabularyService.getVocabularyReviewQueue(
    user.id,
    req.query as unknown as ReviewQueueQuery
  );
  sendSuccess(res, result);
}

export async function reviewVocabulary(
  req: Request,
  res: Response
): Promise<void> {
  const user = requireUser(req);
  const id = req.params.id as string;
  const result = await vocabularyService.reviewVocabulary(
    user.id,
    id,
    req.body as ReviewVocabularyBody
  );
  sendSuccess(res, result);
}

export async function updateVocabulary(
  req: Request,
  res: Response
): Promise<void> {
  const user = requireUser(req);
  const id = req.params.id as string;
  const result = await vocabularyService.updateVocabulary(
    user.id,
    id,
    req.body as UpdateVocabularyBody
  );
  sendSuccess(res, result);
}

export async function deleteVocabulary(
  req: Request,
  res: Response
): Promise<void> {
  const user = requireUser(req);
  const id = req.params.id as string;
  const result = await vocabularyService.deleteVocabulary(user.id, id);
  sendSuccess(res, result);
}
