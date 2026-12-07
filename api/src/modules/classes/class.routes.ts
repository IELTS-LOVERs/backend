import { Router } from "express";
import { authenticate } from "../../common/middlewares/auth.middleware.js";
import { requireRoles } from "../../common/middlewares/rbac.middleware.js";
import { requireTeacherMode } from "../../common/middlewares/teacher-mode.middleware.js";
import { validate } from "../../common/middlewares/validate.middleware.js";
import * as practiceController from "../practice/practice.controller.js";
import { IndividualWeeklyReportQuerySchema, WeeklyReportQuerySchema } from "../practice/practice.validation.js";
import * as classController from "./class.controller.js";
import {
  AddStudentSchema,
  BatchAddStudentsSchema,
  CreateClassSchema,
  JoinClassSchema,
  UpdateClassSchema,
} from "./class.validation.js";

const router = Router();

router.get(
  "/:classId/reports/weekly/students/:studentId",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(IndividualWeeklyReportQuerySchema),
  practiceController.getIndividualWeeklyReport
);

router.get(
  "/:classId/reports/weekly.csv",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(WeeklyReportQuerySchema),
  practiceController.getClassWeeklyReportCsv
);
router.get(
  "/:classId/reports/weekly",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(WeeklyReportQuerySchema),
  practiceController.getClassWeeklyReport
);

router.get("/", authenticate, classController.getClasses);
router.post(
  "/",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(CreateClassSchema),
  classController.createClass
);
router.post(
  "/join",
  authenticate,
  requireRoles("student"),
  validate(JoinClassSchema),
  classController.joinClass
);
// REQ-002: học sinh tự rời lớp.
router.post(
  "/:id/leave",
  authenticate,
  requireRoles("student"),
  classController.leaveClass
);
router.get("/:id", authenticate, classController.getClassDetail);
router.patch(
  "/:id",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(UpdateClassSchema),
  classController.updateClass
);
router.delete(
  "/:id",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  classController.deleteClass
);
router.post(
  "/:id/students/batch",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(BatchAddStudentsSchema),
  classController.batchAddStudents
);
router.post(
  "/:id/students",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  validate(AddStudentSchema),
  classController.addStudent
);
router.delete(
  "/:id/students/:studentId",
  authenticate,
  requireRoles("teacher", "admin"),
  requireTeacherMode("full"),
  classController.removeStudent
);

export { router as classRoutes };
export default router;
