import type { NextFunction, Request, Response } from "express";
import { sendSuccess } from "../../common/utils/response.util.js";
import * as practiceService from "../practice/practice.service.js";
import type { HeatmapQuery } from "../practice/practice.validation.js";
import * as studyPlanService from "./study-plan.service.js";
import type { CreateStudyPlanBody } from "./study-plan.validation.js";

export async function getCurrentStudyPlan(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await studyPlanService.getCurrentStudyPlan(req.user!.id);
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
}

export async function createStudyPlan(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await studyPlanService.createStudyPlan(
      req.user!.id,
      req.body as CreateStudyPlanBody
    );
    sendSuccess(res, result, 201);
  } catch (err) {
    next(err);
  }
}

export async function regenerateCurrentStudyPlan(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await studyPlanService.regenerateCurrentStudyPlan(
      req.user!.id
    );
    sendSuccess(res, result, 201);
  } catch (err) {
    next(err);
  }
}

export async function getStudyPlanHeatmap(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await practiceService.getPracticeHeatmap(
      req.user!,
      req.query as unknown as HeatmapQuery
    );
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
}

export async function getStudentStudyPlan(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await studyPlanService.getStudentStudyPlan(
      req.user!,
      String(req.params.id)
    );
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
}

export async function regenerateStudentStudyPlan(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const result = await studyPlanService.regenerateStudentStudyPlan(
      req.user!,
      String(req.params.id)
    );
    sendSuccess(res, result, 201);
  } catch (err) {
    next(err);
  }
}
