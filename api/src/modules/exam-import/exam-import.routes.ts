import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { requireTeacherMode } from "../../common/middlewares/teacher-mode.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as examImportController from "./exam-import.controller.js";
import {
  CommitExamImportSchema,
  CreateExamImportSchema,
  ExamImportIdParamSchema,
  ListExamImportsSchema,
  PatchExamImportDraftSchema,
} from "./exam-import.validation.js";

const router = Router();

router.use(authenticate, requireRoles("teacher", "admin"), requireTeacherMode("full"));

router.post("/", validate(CreateExamImportSchema), examImportController.createImport);
router.get("/", validate(ListExamImportsSchema), examImportController.listImports);
router.get("/:id", validate(ExamImportIdParamSchema), examImportController.getImport);
router.patch("/:id/draft", validate(PatchExamImportDraftSchema), examImportController.patchDraft);
router.post("/:id/commit", validate(CommitExamImportSchema), examImportController.commitImport);
router.post("/:id/retry", validate(ExamImportIdParamSchema), examImportController.retryImport);
router.delete("/:id", validate(ExamImportIdParamSchema), examImportController.deleteImport);

export { router as examImportRoutes };
export default router;
