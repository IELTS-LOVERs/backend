import type { NextFunction, Request, Response } from "express";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as discussionService from "./discussion.service.js";
import type {
  CreateDiscussionBody,
  GetRepliesQuery,
  HideDiscussionBody,
  ListDiscussionsQuery,
  ListUnansweredQuery,
  UpdateDiscussionBody,
} from "./discussion.validation.js";

export async function listDiscussions(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const query = req.query as unknown as Omit<
      ListDiscussionsQuery,
      "examId" | "courseLessonId"
    > & {
      examId?: string;
      courseLessonId?: string;
    };
    const examId = req.params.examId ? String(req.params.examId) : query.examId;
    const courseLessonId = req.params.lessonId
      ? String(req.params.lessonId)
      : query.courseLessonId;
    const courseSlug = req.params.slug ? String(req.params.slug) : undefined;
    const result = await discussionService.listDiscussions(
      {
        examId,
        courseLessonId,
        courseSlug,
        sort: query.sort ?? "top",
        cursor: query.cursor,
        limit: query.limit ?? 20,
        lockedPreview: Boolean(query.lockedPreview),
      },
      req.user!
    );
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
}

export async function listUnansweredDiscussions(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await discussionService.listUnansweredDiscussions(
      req.query as unknown as ListUnansweredQuery,
      req.user!
    );
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
}

export async function getReplies(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await discussionService.getReplies(
      String(req.params.id),
      req.query as unknown as GetRepliesQuery,
      req.user!
    );
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
}

export async function createComment(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const body = req.body as Omit<
      CreateDiscussionBody,
      "examId" | "courseLessonId"
    > & {
      examId?: string;
      courseLessonId?: string;
    };
    const examId = req.params.examId ? String(req.params.examId) : body.examId;
    const courseLessonId = req.params.lessonId
      ? String(req.params.lessonId)
      : body.courseLessonId;
    const courseSlug = req.params.slug ? String(req.params.slug) : undefined;
    const result = await discussionService.createComment(
      { ...body, examId, courseLessonId, courseSlug },
      req.user!
    );
    sendSuccess(res, result, 201);
  } catch (err) {
    next(err);
  }
}

export async function updateComment(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await discussionService.updateComment(
      String(req.params.id),
      req.body as UpdateDiscussionBody,
      req.user!
    );
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
}

export async function deleteComment(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await discussionService.deleteComment(
      String(req.params.id),
      req.user!
    );
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
}

export async function toggleVote(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await discussionService.toggleVote(
      String(req.params.id),
      req.user!
    );
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
}

export async function pinComment(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await discussionService.pinComment(
      String(req.params.id),
      req.user!
    );
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
}

export async function unpinComment(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await discussionService.unpinComment(
      String(req.params.id),
      req.user!
    );
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
}

export async function hideComment(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const { reason } = req.body as HideDiscussionBody;
    const result = await discussionService.hideComment(
      String(req.params.id),
      reason,
      req.user!
    );
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
}

export async function restoreComment(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await discussionService.restoreComment(
      String(req.params.id),
      req.user!
    );
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
}

export async function reportComment(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await discussionService.reportComment(
      String(req.params.id),
      req.user!
    );
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
}
