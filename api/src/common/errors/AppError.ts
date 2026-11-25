export type StandardErrorCode =
  | "VALIDATION_ERROR"
  | "INVALID_CREDENTIALS"
  | "OLD_PASSWORD_INCORRECT"
  | "ACCOUNT_PENDING"
  | "ACCOUNT_REJECTED"
  | "ACCOUNT_SUSPENDED"
  | "CLASS_CODE_INVALID"
  | "CLASS_HAS_ACTIVE_ASSIGNMENTS"
  | "COLLECTION_EXISTS"
  | "COLLECTION_HAS_CHILDREN"
  | "INVALID_PARENT"
  | "SAME_COLLECTION"
  | "STUDENT_ALREADY_IN_CLASS"
  | "STUDENT_NOT_IN_CLASS"
  | "STUDENT_ID_REQUIRED"
  | "INVALID_STUDENT_ID"
  | "INVALID_CLASS_ID"
  | "INVALID_EXAM_ID"
  | "CURRICULUM_PART_MISMATCH"
  | "EXAM_ALREADY_SUBMITTED"
  | "EXAM_BAND_CONVERSION_INVALID"
  | "EXAM_CLOSED"
  | "EXAM_EMPTY"
  | "EXAM_GROUP_EMPTY"
  | "EXAM_HAS_ATTEMPTS"
  | "EXAM_INVALID_DATES"
  | "EXAM_INVALID_DURATION"
  | "EXAM_KIND_IMMUTABLE"
  | "EXAM_NOT_CLOSED"
  | "EXAM_NOT_OPENED"
  | "EXAM_NOT_PUBLISHED"
  | "EXAM_CANNOT_EDIT_PUBLISHED"
  | "EXAM_NOT_SUBMITTED"
  | "EXAM_POINTS_EXCEEDS_40"
  | "EXAM_QUESTION_MISSING_ANSWER"
  | "EXAM_SCORING_MODE_IMMUTABLE"
  | "EXAM_SECTION_EMPTY"
  | "PRACTICE_MUST_HAVE_SECTIONS"
  | "PRACTICE_NOT_ASSIGNABLE"
  | "PREMIUM_REQUIRED"
  | "SUBMISSION_IN_PROGRESS"
  | "ATTEMPT_ASSIGNMENT_CONFLICT"
  | "ASSIGNMENT_DEADLINE_PASSED"
  | "ASSIGNMENT_HAS_ACTIVE_ATTEMPTS"
  | "ASSIGNMENT_REQUIRED"
  | "ASSIGNMENT_MAX_ATTEMPTS_REACHED"
  | "MEDIA_NOT_UPLOADED"
  | "MEDIA_INVALID_FILE"
  | "MEDIA_IN_USE"
  | "UNAUTHORIZED"
  | "TOKEN_EXPIRED"
  | "TOKEN_REVOKED"
  | "SESSION_REQUIRED"
  | "SESSION_REPLACED"
  | "REFRESH_TOKEN_INVALID"
  | "FORBIDDEN"
  | "ATTEMPT_NOT_OWNED"
  | "EXAM_EXPIRED"
  | "NOT_FOUND"
  | "CONFLICT"
  | "TOO_MANY_REQUESTS"
  | "INTERNAL_SERVER_ERROR";

export type ErrorCode = StandardErrorCode | (string & {});

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly errorCode: ErrorCode;
  public readonly details?: unknown;

  constructor(statusCode: number, errorCode: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class BadRequestError extends AppError {
  constructor(errorCode: StandardErrorCode, message: string, details?: unknown) {
    super(400, errorCode, message, details);
    this.name = "BadRequestError";
  }
}

export class UnauthorizedError extends AppError {
  constructor(errorCode: StandardErrorCode, message: string, details?: unknown) {
    super(401, errorCode, message, details);
    this.name = "UnauthorizedError";
  }
}

export class ForbiddenError extends AppError {
  constructor(errorCode: StandardErrorCode, message: string, details?: unknown) {
    super(403, errorCode, message, details);
    this.name = "ForbiddenError";
  }
}

export class NotFoundError extends AppError {
  constructor(message = "Tài nguyên yêu cầu không tồn tại.") {
    super(404, "NOT_FOUND", message);
    this.name = "NotFoundError";
  }
}

export class ConflictError extends AppError {
  constructor(errorCode: StandardErrorCode, message: string, details?: unknown) {
    super(409, errorCode, message, details);
    this.name = "ConflictError";
  }
}

export class TooManyRequestsError extends AppError {
  constructor(message = "Vượt quá giới hạn gọi API.") {
    super(429, "TOO_MANY_REQUESTS", message);
    this.name = "TooManyRequestsError";
  }
}
