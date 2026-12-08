import { Router } from "express";
import rateLimit from "express-rate-limit";
import { TooManyRequestsError } from "../../common/errors/AppError.js";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { requireTeacherMode } from "../../common/middlewares/teacher-mode.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as discussionController from "./discussion.controller.js";
import {
  CreateDiscussionByExamParamSchema,
  CreateDiscussionSchema,
  DiscussionIdParamSchema,
  GetRepliesSchema,
  HideDiscussionSchema,
  ListDiscussionsByExamParamSchema,
  ListDiscussionsSchema,
  ListUnansweredDiscussionsSchema,
  UpdateDiscussionSchema,
} from "./discussion.validation.js";

export const discussionCommentLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id ?? "anonymous",
  handler: (_req, _res, next) => {
    next(
      new TooManyRequestsError(
        "Bạn đăng quá nhanh, thử lại sau ít phút."
      )
    );
  },
});

const discussionRoutes = Router();

// Static route mounted BEFORE /:id routes
discussionRoutes.get(
  "/unanswered",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(ListUnansweredDiscussionsSchema),
  discussionController.listUnansweredDiscussions
);

discussionRoutes.get(
  "/",
  authenticate,
  validate(ListDiscussionsSchema),
  discussionController.listDiscussions
);
discussionRoutes.get(
  "/exam/:examId",
  authenticate,
  validate(ListDiscussionsByExamParamSchema),
  discussionController.listDiscussions
);

discussionRoutes.post(
  "/",
  authenticate,
  discussionCommentLimiter,
  validate(CreateDiscussionSchema),
  discussionController.createComment
);
discussionRoutes.post(
  "/exam/:examId",
  authenticate,
  discussionCommentLimiter,
  validate(CreateDiscussionByExamParamSchema),
  discussionController.createComment
);

discussionRoutes.get(
  "/:id/replies",
  authenticate,
  validate(GetRepliesSchema),
  discussionController.getReplies
);
discussionRoutes.patch(
  "/:id",
  authenticate,
  validate(UpdateDiscussionSchema),
  discussionController.updateComment
);
discussionRoutes.delete(
  "/:id",
  authenticate,
  validate(DiscussionIdParamSchema),
  discussionController.deleteComment
);
discussionRoutes.post(
  "/:id/vote",
  authenticate,
  validate(DiscussionIdParamSchema),
  discussionController.toggleVote
);
discussionRoutes.post(
  "/:id/pin",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(DiscussionIdParamSchema),
  discussionController.pinComment
);
discussionRoutes.post(
  "/:id/unpin",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(DiscussionIdParamSchema),
  discussionController.unpinComment
);
discussionRoutes.post(
  "/:id/hide",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(HideDiscussionSchema),
  discussionController.hideComment
);
discussionRoutes.post(
  "/:id/restore",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(DiscussionIdParamSchema),
  discussionController.restoreComment
);
discussionRoutes.post(
  "/:id/report",
  authenticate,
  validate(DiscussionIdParamSchema),
  discussionController.reportComment
);

export { discussionRoutes };
export default discussionRoutes;
