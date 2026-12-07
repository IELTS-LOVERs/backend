import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { requireTeacherMode } from "../../common/middlewares/teacher-mode.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as examController from "./exam.controller.js";
import {
  CreateExamSchema,
  DeleteExamSchema,
  ListExamsSchema,
  ReorderCurriculumSchema,
  UpdateExamCurriculumSchema,
  UpdateExamLessonSchema,
  UpdateExamMetadataSchema,
  UpdateExamResourcesSchema,
  UpdateExamSchema,
} from "./exam.validation.js";

const router = Router();

router.get("/", authenticate, requireTeacherMode("full"), validate(ListExamsSchema), examController.listExams);
router.patch(
  "/curriculum/reorder",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(ReorderCurriculumSchema),
  examController.reorderCurriculum
);
router.get("/:id", authenticate, requireTeacherMode("full"), examController.getExam);

router.use(authenticate, requireRoles("teacher", "admin"), requireTeacherMode("full"));

router.post("/", validate(CreateExamSchema), examController.createExam);
router.put("/:id", validate(UpdateExamSchema), examController.updateExam);
router.patch("/:id/metadata", validate(UpdateExamMetadataSchema), examController.updateExamMetadata);
router.patch("/:id/resources", validate(UpdateExamResourcesSchema), examController.updateExamResources);
router.patch("/:id/curriculum", validate(UpdateExamCurriculumSchema), examController.updateExamCurriculum);
router.patch("/:id/lesson", validate(UpdateExamLessonSchema), examController.updateExamLesson);
router.delete("/:id", validate(DeleteExamSchema), examController.deleteExam);
router.post("/:id/clone", examController.cloneExam);
router.patch("/:id/publish", examController.publishExam);
router.patch("/:id/unpublish", examController.unpublishExam);
router.patch("/:id/close", examController.closeExam);
router.patch("/:id/reopen", examController.reopenExam);
router.patch("/:id/to-draft", examController.convertExamToDraft);

export { router as examRoutes };
export default router;
