import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as writingRevisionController from "./writing-revision.controller.js";
import {
  GetWritingRevisionsSchema,
  ImportAiSuggestionsSchema,
  ResolveWritingSuggestionSchema,
  UpdateWritingRevisionSchema,
} from "./writing-revision.validation.js";

const router = Router();

router.get(
  "/:attemptId",
  authenticate,
  validate(GetWritingRevisionsSchema),
  writingRevisionController.getRevisions
);

router.put(
  "/:attemptId/:task",
  authenticate,
  requireRoles("teacher", "admin"),
  validate(UpdateWritingRevisionSchema),
  writingRevisionController.updateRevision
);

router.post(
  "/:attemptId/:task/resolve",
  authenticate,
  validate(ResolveWritingSuggestionSchema),
  writingRevisionController.resolveSuggestion
);

router.post(
  "/:attemptId/:task/import-ai",
  authenticate,
  requireRoles("teacher", "admin"),
  validate(ImportAiSuggestionsSchema),
  writingRevisionController.importAi
);

export { router as writingRevisionRoutes };
export default router;
