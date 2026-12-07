import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { requireTeacherMode } from "../../common/middlewares/teacher-mode.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as collectionController from "./collection.controller.js";
import {
  AddExamsToCollectionSchema,
  CreateCollectionSchema,
  DeleteCollectionSchema,
  GetCollectionSchema,
  ListCollectionsSchema,
  MoveExamsBetweenCollectionsSchema,
  RemoveExamFromCollectionSchema,
  ReorderExamsInCollectionSchema,
  UpdateCollectionSchema,
  UpdateExamInCollectionSchema,
} from "./collection.validation.js";

const router = Router();

router.get(
  "/",
  authenticate,
  requireTeacherMode("full"),
  validate(ListCollectionsSchema),
  collectionController.listCollections
);

router.get(
  "/tree",
  authenticate,
  requireTeacherMode("full"),
  collectionController.getCollectionTree
);

router.get(
  "/:id",
  authenticate,
  requireTeacherMode("full"),
  validate(GetCollectionSchema),
  collectionController.getCollection
);

router.use(authenticate, requireRoles("teacher", "admin"), requireTeacherMode("full"));

router.post(
  "/",
  validate(CreateCollectionSchema),
  collectionController.createCollection
);

router.put(
  "/:id",
  validate(UpdateCollectionSchema),
  collectionController.updateCollection
);

router.delete(
  "/:id",
  validate(DeleteCollectionSchema),
  collectionController.deleteCollection
);

router.post(
  "/:id/exams",
  validate(AddExamsToCollectionSchema),
  collectionController.addExamsToCollection
);

router.post(
  "/:id/move-exams",
  validate(MoveExamsBetweenCollectionsSchema),
  collectionController.moveExamsBetweenCollections
);

// IMPORTANT: /reorder must be mounted BEFORE /:id/exams/:examId
router.patch(
  "/:id/exams/reorder",
  validate(ReorderExamsInCollectionSchema),
  collectionController.reorderExamsInCollection
);

router.delete(
  "/:id/exams/:examId",
  validate(RemoveExamFromCollectionSchema),
  collectionController.removeExamFromCollection
);

router.patch(
  "/:id/exams/:examId",
  validate(UpdateExamInCollectionSchema),
  collectionController.updateExamInCollection
);

export { router as collectionRoutes };
export default router;
