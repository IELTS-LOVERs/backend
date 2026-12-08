import { Readable } from "node:stream";
import type { Server } from "node:http";
import express from "express";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAuthUserCache } from "../../common/middlewares/auth.middleware.js";
import { errorHandler } from "../../common/middlewares/errorHandler.js";
import { env } from "../../config/env.js";
import { minioClient } from "../../config/minio.js";
import { signAccessToken } from "../auth/auth.service.js";
import { MediaModel } from "../media/media.model.js";
import { UserModel, type IUser } from "../users/user.model.js";
import { CourseChapterModel } from "./course-chapter.model.js";
import { CourseEnrollmentModel } from "./course-enrollment.model.js";
import { CourseLessonProgressModel } from "./course-lesson-progress.model.js";
import { CourseLessonModel } from "./course-lesson.model.js";
import { CourseModel } from "./course.model.js";
import { courseRoutes } from "./course.routes.js";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const testApp = express();
  testApp.use(express.json());
  testApp.use("/api/courses", courseRoutes);
  testApp.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = testApp.listen(0, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

beforeEach(() => {
  invalidateAuthUserCache();
});

afterEach(() => {
  invalidateAuthUserCache();
  vi.restoreAllMocks();
});

function mockStudent(id = new mongoose.Types.ObjectId()) {
  const sid = `sess-${id.toString()}`;
  const user = {
    _id: id,
    email: "pdf-student@test.com",
    role: "student",
    status: "active",
    accountTier: "free",
    tokenVersion: 0,
    activeSessionId: sid,
  } as unknown as IUser;
  vi.spyOn(UserModel, "findById").mockReturnValue({
    select: vi.fn().mockResolvedValue(user),
  } as never);
  return { id, token: signAccessToken(user, sid) };
}

describe("Protected Course PDF Proxy (GET /api/courses/:slug/lessons/:lessonId/pdf/:docId)", () => {
  it("requires authentication (401) even when lesson isFreePreview=true", async () => {
    const lessonId = new mongoose.Types.ObjectId().toString();
    const docId = new mongoose.Types.ObjectId().toString();

    const res = await fetch(
      `${baseUrl}/api/courses/ielts-found/lessons/${lessonId}/pdf/${docId}`
    );
    expect(res.status).toBe(401);
  });

  it("streams PDF inline with private/no-store/nosniff headers and never returns a presigned S3 URL", async () => {
    const { id: studentId, token } = mockStudent();
    const courseId = new mongoose.Types.ObjectId();
    const chapterId = new mongoose.Types.ObjectId();
    const lessonId = new mongoose.Types.ObjectId();
    const docId = new mongoose.Types.ObjectId();
    const mediaId = new mongoose.Types.ObjectId();

    vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: courseId,
        slug: "ielts-found",
        accessModel: "standalone",
        unlockMode: "free_order",
        status: "published",
      }),
    } as never);
    vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: new mongoose.Types.ObjectId(),
        userId: studentId,
        courseId,
        status: "active",
        source: "vietqr",
        expiresAt: null,
      }),
    } as never);
    vi.spyOn(CourseLessonProgressModel, "find").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce([]),
    } as never);
    vi.spyOn(CourseChapterModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ _id: chapterId, courseId, order: 0 }]),
      }),
    } as never);
    vi.spyOn(CourseLessonModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          {
            _id: lessonId,
            courseId,
            chapterId,
            order: 0,
            isFreePreview: false,
            status: "published",
            documents: [
              {
                _id: docId,
                title: "Tài liệu buổi 1",
                category: "class_material",
                mediaId,
              },
            ],
          },
        ]),
      }),
    } as never);
    vi.spyOn(MediaModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: mediaId,
          key: "uploads/document/2026/12/lesson1.pdf",
          type: "document",
          mimeType: "application/pdf",
          originalName: "lesson1.pdf",
          status: "confirmed",
        }),
      }),
    } as never);

    const pdfBytes = Buffer.from("%PDF-1.4\n%test-pdf-content\n%%EOF");
    const getObjectSpy = vi
      .spyOn(minioClient, "getObject")
      .mockResolvedValueOnce(Readable.from([pdfBytes]) as never);

    const res = await fetch(
      `${baseUrl}/api/courses/ielts-found/lessons/${lessonId.toString()}/pdf/${docId.toString()}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );

    expect(res.status).toBe(200);
    expect(getObjectSpy).toHaveBeenCalledWith(
      env.MINIO_BUCKET,
      "uploads/document/2026/12/lesson1.pdf"
    );
    expect(res.headers.get("content-type")).toContain("application/pdf");
    expect(res.headers.get("content-disposition")).toContain("inline");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const received = Buffer.from(await res.arrayBuffer());
    expect(received.equals(pdfBytes)).toBe(true);
  });

  it("blocks non-enrolled students from non-preview PDF with 403 COURSE_NOT_ENROLLED", async () => {
    const { token } = mockStudent();
    const courseId = new mongoose.Types.ObjectId();
    const chapterId = new mongoose.Types.ObjectId();
    const lessonId = new mongoose.Types.ObjectId();
    const docId = new mongoose.Types.ObjectId();

    vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce({
        _id: courseId,
        slug: "ielts-found",
        accessModel: "standalone",
        unlockMode: "free_order",
        status: "published",
      }),
    } as never);
    vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce(null),
    } as never);
    vi.spyOn(CourseLessonProgressModel, "find").mockReturnValueOnce({
      lean: vi.fn().mockResolvedValueOnce([]),
    } as never);
    vi.spyOn(CourseChapterModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([{ _id: chapterId, courseId, order: 0 }]),
      }),
    } as never);
    vi.spyOn(CourseLessonModel, "find").mockReturnValueOnce({
      sort: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([
          {
            _id: lessonId,
            courseId,
            chapterId,
            order: 0,
            isFreePreview: false,
            status: "published",
            documents: [
              {
                _id: docId,
                title: "Slide",
                category: "slide",
                mediaId: new mongoose.Types.ObjectId(),
              },
            ],
          },
        ]),
      }),
    } as never);

    const res = await fetch(
      `${baseUrl}/api/courses/ielts-found/lessons/${lessonId.toString()}/pdf/${docId.toString()}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("COURSE_NOT_ENROLLED");
  });

  it("returns 404 COURSE_PDF_NOT_FOUND when docId missing, media missing, or minioClient.getObject fails (missing SeaweedFS key)", async () => {
    const { id: studentId, token } = mockStudent();
    const courseId = new mongoose.Types.ObjectId();
    const chapterId = new mongoose.Types.ObjectId();
    const lessonId = new mongoose.Types.ObjectId();
    const docId = new mongoose.Types.ObjectId();
    const missingDocId = new mongoose.Types.ObjectId();
    const mediaId = new mongoose.Types.ObjectId();

    const setupLesson = () => {
      vi.spyOn(CourseModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: courseId,
          slug: "ielts-found",
          accessModel: "standalone",
          unlockMode: "free_order",
          status: "published",
        }),
      } as never);
      vi.spyOn(CourseEnrollmentModel, "findOne").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: new mongoose.Types.ObjectId(),
          userId: studentId,
          courseId,
          status: "active",
          source: "vietqr",
          expiresAt: null,
        }),
      } as never);
      vi.spyOn(CourseLessonProgressModel, "find").mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce([]),
      } as never);
      vi.spyOn(CourseChapterModel, "find").mockReturnValueOnce({
        sort: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce([{ _id: chapterId, courseId, order: 0 }]),
        }),
      } as never);
      vi.spyOn(CourseLessonModel, "find").mockReturnValueOnce({
        sort: vi.fn().mockReturnValueOnce({
          lean: vi.fn().mockResolvedValueOnce([
            {
              _id: lessonId,
              courseId,
              chapterId,
              order: 0,
              isFreePreview: false,
              status: "published",
              documents: [
                {
                  _id: docId,
                  title: "Handout",
                  category: "class_material",
                  mediaId,
                },
              ],
            },
          ]),
        }),
      } as never);
    };

    // 1. Missing docId -> 404 COURSE_PDF_NOT_FOUND
    setupLesson();
    const missingDocRes = await fetch(
      `${baseUrl}/api/courses/ielts-found/lessons/${lessonId.toString()}/pdf/${missingDocId.toString()}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(missingDocRes.status).toBe(404);
    expect(((await missingDocRes.json()) as { error: { code: string } }).error.code).toBe(
      "COURSE_PDF_NOT_FOUND"
    );

    // 2. Missing/unconfirmed Media -> 404 COURSE_PDF_NOT_FOUND
    setupLesson();
    vi.spyOn(MediaModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce(null),
      }),
    } as never);
    const missingMediaRes = await fetch(
      `${baseUrl}/api/courses/ielts-found/lessons/${lessonId.toString()}/pdf/${docId.toString()}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(missingMediaRes.status).toBe(404);
    expect(((await missingMediaRes.json()) as { error: { code: string } }).error.code).toBe(
      "COURSE_PDF_NOT_FOUND"
    );

    // 3. minioClient.getObject rejects (NoSuchKey in SeaweedFS) -> 404 COURSE_PDF_NOT_FOUND instead of 500
    setupLesson();
    vi.spyOn(MediaModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: mediaId,
          key: "uploads/document/2026/12/missing-key.pdf",
          type: "document",
          mimeType: "application/pdf",
          originalName: "missing-key.pdf",
          status: "confirmed",
        }),
      }),
    } as never);
    vi.spyOn(minioClient, "getObject").mockRejectedValueOnce(
      Object.assign(new Error("The specified key does not exist."), { code: "NoSuchKey" })
    );

    const noSuchKeyRes = await fetch(
      `${baseUrl}/api/courses/ielts-found/lessons/${lessonId.toString()}/pdf/${docId.toString()}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(noSuchKeyRes.status).toBe(404);
    expect(((await noSuchKeyRes.json()) as { error: { code: string } }).error.code).toBe(
      "COURSE_PDF_NOT_FOUND"
    );

    // 4. Non-PDF / non-document media (IDOR defense-in-depth) -> 404 COURSE_PDF_NOT_FOUND
    setupLesson();
    vi.spyOn(MediaModel, "findById").mockReturnValueOnce({
      select: vi.fn().mockReturnValueOnce({
        lean: vi.fn().mockResolvedValueOnce({
          _id: mediaId,
          key: "uploads/audio/2026/12/private-speaking.webm",
          type: "audio",
          mimeType: "audio/webm",
          originalName: "private-speaking.webm",
          status: "confirmed",
        }),
      }),
    } as never);
    const nonPdfRes = await fetch(
      `${baseUrl}/api/courses/ielts-found/lessons/${lessonId.toString()}/pdf/${docId.toString()}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(nonPdfRes.status).toBe(404);
    expect(((await nonPdfRes.json()) as { error: { code: string } }).error.code).toBe(
      "COURSE_PDF_NOT_FOUND"
    );
  });
});
