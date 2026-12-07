import type { Request, Response } from "express";
import { ForbiddenError } from "../../common/errors/AppError.js";
import { requireUser } from "../../common/middlewares/auth.middleware.js";
import { hasProAccess } from "../../common/utils/pro-access.util.js";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as dictionaryService from "./dictionary.service.js";
import type { LookupQuery, TranslateBody } from "./dictionary.validation.js";

export async function lookup(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  if (!hasProAccess(user)) {
    throw new ForbiddenError(
      "PREMIUM_REQUIRED",
      "Tính năng từ điển chỉ dành cho tài khoản PRO."
    );
  }

  const query = req.query as unknown as LookupQuery;
  const result = await dictionaryService.lookupWord(query);
  sendSuccess(res, result);
}

export async function translate(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  if (!hasProAccess(user)) {
    throw new ForbiddenError(
      "PREMIUM_REQUIRED",
      "Tính năng dịch ngữ cảnh AI chỉ dành cho tài khoản PRO."
    );
  }

  const body = req.body as TranslateBody;
  const result = await dictionaryService.translatePhrase(user.id, body);
  sendSuccess(res, result);
}
