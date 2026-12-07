import {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { ForbiddenError } from "../../common/errors/AppError.js";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { createRateLimiter } from "../../common/middlewares/rateLimiter.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import { hasProAccess } from "../../common/utils/pro-access.util.js";
import * as vocabularyController from "./vocabulary.controller.js";
import {
  BulkSaveVocabularySchema,
  ExistsVocabularyQuerySchema,
  ListVocabularyQuerySchema,
  ReviewQueueQuerySchema,
  ReviewVocabularySchema,
  SaveVocabularySchema,
  UpdateVocabularySchema,
  VocabularyIdParamSchema,
} from "./vocabulary.validation.js";

function requireProVocabularyAccess(
  req: Request,
  _res: Response,
  next: NextFunction
): void {
  if (!hasProAccess(req.user)) {
    next(
      new ForbiddenError(
        "PREMIUM_REQUIRED",
        "Tính năng lưu và ôn tập từ vựng chỉ dành cho tài khoản PRO."
      )
    );
    return;
  }
  next();
}

const saveRateLimiter = createRateLimiter(60, 60_000);

const vocabularyRoutes = Router();

vocabularyRoutes.use(authenticate, requireRoles("student"));

vocabularyRoutes.post(
  "/",
  requireProVocabularyAccess,
  saveRateLimiter,
  validate(SaveVocabularySchema),
  vocabularyController.saveVocabulary
);

vocabularyRoutes.post(
  "/bulk",
  requireProVocabularyAccess,
  saveRateLimiter,
  validate(BulkSaveVocabularySchema),
  vocabularyController.bulkSaveVocabulary
);

vocabularyRoutes.get(
  "/",
  validate(ListVocabularyQuerySchema),
  vocabularyController.listVocabulary
);

vocabularyRoutes.get("/stats", vocabularyController.getVocabularyStats);

vocabularyRoutes.get("/tags", vocabularyController.getVocabularyTags);

vocabularyRoutes.get(
  "/exists",
  validate(ExistsVocabularyQuerySchema),
  vocabularyController.checkVocabularyExists
);

vocabularyRoutes.get(
  "/review-queue",
  requireProVocabularyAccess,
  validate(ReviewQueueQuerySchema),
  vocabularyController.getReviewQueue
);

vocabularyRoutes.post(
  "/:id/review",
  requireProVocabularyAccess,
  validate(ReviewVocabularySchema),
  vocabularyController.reviewVocabulary
);

vocabularyRoutes.patch(
  "/:id",
  validate(UpdateVocabularySchema),
  vocabularyController.updateVocabulary
);

vocabularyRoutes.delete(
  "/:id",
  validate(VocabularyIdParamSchema),
  vocabularyController.deleteVocabulary
);

export { vocabularyRoutes };
