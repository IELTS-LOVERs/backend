import mongoose from "mongoose";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "../../common/errors/AppError.js";
import { env } from "../../config/env.js";
import { clearPresignCache, minioPresignClient } from "../../config/minio.js";
import { ExamModel } from "../exams/exam.model.js";
import { CollectionModel } from "./collection.model.js";
import {
  addExamsToCollection,
  createCollection,
  deleteCollection,
  getCollectionDetail,
  getCollectionTree,
  listCollections,
  moveExamsToCollection,
  removeExamFromCollection,
  reorderExamsInCollection,
  updateCollection,
  updateExamInCollection,
} from "./collection.service.js";

function mockExamOwnershipFind(examIds: string[], createdBy: string) {
  return vi.spyOn(ExamModel, "find").mockReturnValue({
    select: vi.fn().mockReturnValue({
      lean: vi.fn().mockReturnValue({
        exec: vi.fn().mockResolvedValue(
          examIds.map((id) => ({
            _id: new mongoose.Types.ObjectId(id),
            createdBy: new mongoose.Types.ObjectId(createdBy),
          }))
        ),
      }),
    }),
  } as never);
}

describe("Collection Service", () => {
  const teacherId = new mongoose.Types.ObjectId().toString();
  const otherTeacherId = new mongoose.Types.ObjectId().toString();
  const adminId = new mongoose.Types.ObjectId().toString();
  const collectionId = new mongoose.Types.ObjectId().toString();

  beforeEach(() => {
    clearPresignCache();
    vi.restoreAllMocks();
  });

  describe("createCollection", () => {
    it("creates collection with normalized bannerUrl when name is unique", async () => {
      vi.spyOn(CollectionModel, "findOne").mockReturnValue({
        sort: vi.fn().mockReturnValue({
          exec: vi.fn().mockResolvedValue(null),
        }),
        exec: vi.fn().mockResolvedValue(null),
      } as never);

      const mockCol = {
        _id: collectionId,
        name: "Cambridge IELTS 18",
        parentId: null,
        orderIndex: 0,
        createdBy: teacherId,
      };

      const createSpy = vi
        .spyOn(CollectionModel, "create")
        .mockResolvedValue(mockCol as never);

      const key = "uploads/image/2026/10/banner.png";
      const res = await createCollection(
        {
          name: "Cambridge IELTS 18",
          orderIndex: 0,
          bannerUrl: `${env.PUBLIC_MEDIA_URL}/${key}?X-Amz-Signature=deadbeef`,
        },
        teacherId
      );

      expect(res.name).toBe("Cambridge IELTS 18");
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          bannerUrl: `${env.PUBLIC_MEDIA_URL.replace(/\/+$/, "")}/${key}`,
        })
      );
    });

    it("throws ConflictError when collection name already exists", async () => {
      vi.spyOn(CollectionModel, "findOne").mockReturnValue({
        exec: vi.fn().mockResolvedValue({ _id: "existing_id", name: "Cambridge IELTS 18" }),
      } as never);

      await expect(
        createCollection(
          {
            name: "Cambridge IELTS 18",
          },
          teacherId
        )
      ).rejects.toThrow(ConflictError);
    });

    it("throws BadRequestError if parent collection is already a sub-collection (max 2 levels)", async () => {
      vi.spyOn(CollectionModel, "findOne").mockReturnValue({
        exec: vi.fn().mockResolvedValue(null),
      } as never);

      const mockParent = {
        _id: new mongoose.Types.ObjectId(),
        name: "Cam 18",
        parentId: new mongoose.Types.ObjectId(),
        createdBy: new mongoose.Types.ObjectId(teacherId),
      };

      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue(mockParent),
      } as never);

      await expect(
        createCollection(
          {
            name: "Cam 18 Sub",
            parentId: mockParent._id.toString(),
          },
          teacherId,
          "teacher"
        )
      ).rejects.toThrow(BadRequestError);
    });

    it("forbids teacher from creating a child collection under another teacher's parentId, allows admin", async () => {
      vi.spyOn(CollectionModel, "findOne").mockReturnValue({
        exec: vi.fn().mockResolvedValue(null),
      } as never);

      const foreignParent = {
        _id: new mongoose.Types.ObjectId(),
        name: "Teacher B Root",
        parentId: null,
        createdBy: new mongoose.Types.ObjectId(otherTeacherId),
      };

      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue(foreignParent),
      } as never);
      const createSpy = vi.spyOn(CollectionModel, "create");

      await expect(
        createCollection(
          {
            name: "Unauthorized Child",
            parentId: foreignParent._id.toString(),
            orderIndex: 1,
          },
          teacherId,
          "teacher"
        )
      ).rejects.toThrow(ForbiddenError);
      expect(createSpy).not.toHaveBeenCalled();

      createSpy.mockResolvedValue({
        _id: new mongoose.Types.ObjectId(),
        name: "Admin Child",
        parentId: foreignParent._id,
        orderIndex: 1,
        createdBy: adminId,
      } as never);

      const adminRes = await createCollection(
        {
          name: "Admin Child",
          parentId: foreignParent._id.toString(),
          orderIndex: 1,
        },
        adminId,
        "admin"
      );
      expect(adminRes.name).toBe("Admin Child");
      expect(createSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("listCollections", () => {
    it("uses DB collation/skip/limit, aggregates stats case-insensitively, and resolves private bannerUrl", async () => {
      const originalPolicy = env.MINIO_BUCKET_POLICY;
      try {
        (env as { MINIO_BUCKET_POLICY: "private" | "public-read" }).MINIO_BUCKET_POLICY =
          "private";
        const key = "uploads/image/2026/10/cam.png";
        const mockDocs = [
          {
            _id: collectionId,
            name: "Cambridge",
            parentId: null,
            bannerUrl: `${env.PUBLIC_MEDIA_URL}/${key}`,
            orderIndex: 1,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ];

        const limitMock = vi.fn().mockReturnValue({
          lean: vi.fn().mockReturnValue({
            exec: vi.fn().mockResolvedValue(mockDocs),
          }),
        });
        const skipMock = vi.fn().mockReturnValue({ limit: limitMock });
        const sortMock = vi.fn().mockReturnValue({ skip: skipMock });
        const collationMock = vi.fn().mockReturnValue({ sort: sortMock });
        const selectMock = vi.fn().mockReturnValue({ collation: collationMock });
        vi.spyOn(CollectionModel, "find").mockReturnValue({
          select: selectMock,
        } as never);

        vi.spyOn(CollectionModel, "countDocuments").mockReturnValue({
          exec: vi.fn().mockResolvedValue(12),
        } as never);

        vi.spyOn(CollectionModel, "aggregate").mockResolvedValue([
          { _id: collectionId, count: 2 },
        ] as never);

        vi.spyOn(ExamModel, "aggregate").mockResolvedValue([
          {
            _id: "  cambridge ",
            totalExams: 4,
            readingCount: 2,
            listeningCount: 2,
            writingCount: 0,
          },
        ] as never);

        vi.spyOn(minioPresignClient, "presignedGetObject").mockResolvedValue(
          `https://minio.example.com/${key}?X-Amz-Signature=signed`
        );

        const res = await listCollections(teacherId, "teacher", { page: 2, limit: 5 });

        expect(collationMock).toHaveBeenCalledWith({ locale: "vi", numericOrdering: true });
        expect(skipMock).toHaveBeenCalledWith(5);
        expect(limitMock).toHaveBeenCalledWith(5);
        expect(res.collections).toHaveLength(1);
        expect(res.collections[0].name).toBe("Cambridge");
        expect(res.collections[0].childCount).toBe(2);
        expect(res.collections[0].examCount).toBe(4);
        expect(res.collections[0].bannerUrl).toContain("X-Amz-Signature=signed");
        expect(res.total).toBe(12);
        expect(res.totalPages).toBe(3);
      } finally {
        (env as { MINIO_BUCKET_POLICY: "private" | "public-read" }).MINIO_BUCKET_POLICY =
          originalPolicy;
      }
    });

    it("short-circuits aggregates when page has no results", async () => {
      vi.spyOn(CollectionModel, "find").mockReturnValue({
        select: vi.fn().mockReturnValue({
          collation: vi.fn().mockReturnValue({
            sort: vi.fn().mockReturnValue({
              skip: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  lean: vi.fn().mockReturnValue({
                    exec: vi.fn().mockResolvedValue([]),
                  }),
                }),
              }),
            }),
          }),
        }),
      } as never);
      vi.spyOn(CollectionModel, "countDocuments").mockReturnValue({
        exec: vi.fn().mockResolvedValue(0),
      } as never);
      const colAgg = vi.spyOn(CollectionModel, "aggregate");
      const examAgg = vi.spyOn(ExamModel, "aggregate");

      const res = await listCollections(teacherId, "teacher", { page: 1, limit: 10 });
      expect(res.collections).toEqual([]);
      expect(colAgg).not.toHaveBeenCalled();
      expect(examAgg).not.toHaveBeenCalled();
    });

    it("accumulates mixed-case ExamModel.aggregate buckets instead of overwriting statsMap", async () => {
      const mockDocs = [
        {
          _id: collectionId,
          name: "Cam 18",
          parentId: null,
          orderIndex: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ];

      vi.spyOn(CollectionModel, "find").mockReturnValue({
        select: vi.fn().mockReturnValue({
          collation: vi.fn().mockReturnValue({
            sort: vi.fn().mockReturnValue({
              skip: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  lean: vi.fn().mockReturnValue({
                    exec: vi.fn().mockResolvedValue(mockDocs),
                  }),
                }),
              }),
            }),
          }),
        }),
      } as never);
      vi.spyOn(CollectionModel, "countDocuments").mockReturnValue({
        exec: vi.fn().mockResolvedValue(1),
      } as never);
      vi.spyOn(CollectionModel, "aggregate").mockResolvedValue([] as never);
      vi.spyOn(ExamModel, "aggregate").mockResolvedValue([
        {
          _id: "Cam 18",
          totalExams: 3,
          readingCount: 2,
          listeningCount: 1,
          writingCount: 0,
        },
        {
          _id: " cam 18 ",
          totalExams: 1,
          readingCount: 0,
          listeningCount: 0,
          writingCount: 1,
        },
      ] as never);

      const res = await listCollections(teacherId, "teacher", { page: 1, limit: 10 });
      expect(res.collections).toHaveLength(1);
      expect(res.collections[0].examCount).toBe(4);
      expect(res.collections[0].readingCount).toBe(2);
      expect(res.collections[0].listeningCount).toBe(1);
      expect(res.collections[0].writingCount).toBe(1);
    });
  });

  describe("getCollectionTree", () => {
    it("builds hierarchy with root and children and combined exam counts", async () => {
      const rootId = new mongoose.Types.ObjectId();
      const childId = new mongoose.Types.ObjectId();

      const allDocs = [
        {
          _id: rootId,
          name: "Cambridge",
          parentId: null,
          orderIndex: 0,
        },
        {
          _id: childId,
          name: "Cambridge 18",
          parentId: rootId,
          orderIndex: 0,
        },
      ];

      vi.spyOn(CollectionModel, "find").mockReturnValue({
        select: vi.fn().mockReturnValue({
          lean: vi.fn().mockReturnValue({
            exec: vi.fn().mockResolvedValue(allDocs),
          }),
        }),
      } as never);

      vi.spyOn(ExamModel, "aggregate").mockResolvedValue([
        {
          _id: "cambridge 18",
          totalExams: 4,
          readingCount: 4,
          listeningCount: 0,
          writingCount: 0,
        },
      ] as never);

      const tree = await getCollectionTree();
      expect(tree).toHaveLength(1);
      expect(tree[0].name).toBe("Cambridge");
      expect(tree[0].children).toHaveLength(1);
      expect(tree[0].children[0].name).toBe("Cambridge 18");
      expect(tree[0].examCount).toBe(4);
      expect(tree[0].directExamCount).toBe(0);
    });

    it("accumulates mixed-case ExamModel.aggregate buckets in getCollectionTree", async () => {
      const rootId = new mongoose.Types.ObjectId();
      const childId = new mongoose.Types.ObjectId();

      vi.spyOn(CollectionModel, "find").mockReturnValue({
        select: vi.fn().mockReturnValue({
          lean: vi.fn().mockReturnValue({
            exec: vi.fn().mockResolvedValue([
              { _id: rootId, name: "Cambridge", parentId: null, orderIndex: 0 },
              { _id: childId, name: "Cam 18", parentId: rootId, orderIndex: 0 },
            ]),
          }),
        }),
      } as never);

      vi.spyOn(ExamModel, "aggregate").mockResolvedValue([
        {
          _id: "Cam 18",
          totalExams: 3,
          readingCount: 2,
          listeningCount: 1,
          writingCount: 0,
        },
        {
          _id: "cam 18",
          totalExams: 1,
          readingCount: 0,
          listeningCount: 0,
          writingCount: 1,
        },
      ] as never);

      const tree = await getCollectionTree();
      expect(tree).toHaveLength(1);
      expect(tree[0].children[0].examCount).toBe(4);
      expect(tree[0].children[0].readingCount).toBe(2);
      expect(tree[0].children[0].listeningCount).toBe(1);
      expect(tree[0].children[0].writingCount).toBe(1);
      expect(tree[0].examCount).toBe(4);
      expect(tree[0].readingCount).toBe(2);
      expect(tree[0].listeningCount).toBe(1);
      expect(tree[0].writingCount).toBe(1);
    });
  });

  describe("getCollectionDetail", () => {
    it("returns collection and sorted exams using case-insensitive match", async () => {
      const mockCol = {
        _id: collectionId,
        name: "Cambridge IELTS 18",
      };

      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue(mockCol),
      } as never);

      const mockExams = [
        {
          _id: new mongoose.Types.ObjectId(),
          title: "CAM 18 TEST 2 READING PASSAGE 1",
          curriculum: { testNumber: 2, orderIndex: 0, part: 1 },
          sections: [{ skill: "reading", part: 1 }],
        },
        {
          _id: new mongoose.Types.ObjectId(),
          title: "CAM 18 TEST 1 READING PASSAGE 1",
          curriculum: { testNumber: 1, orderIndex: 0, part: 1 },
          sections: [{ skill: "reading", part: 1 }],
        },
      ];

      const examFindSpy = vi.spyOn(ExamModel, "find").mockReturnValue({
        select: vi.fn().mockReturnValue({
          lean: vi.fn().mockReturnValue({
            exec: vi.fn().mockResolvedValue(mockExams),
          }),
        }),
      } as never);

      const res = await getCollectionDetail(collectionId, teacherId, "teacher");
      expect(res.collection.name).toBe("Cambridge IELTS 18");
      expect(res.exams).toHaveLength(2);
      expect(res.exams[0].curriculum?.testNumber).toBe(1);
      expect(res.exams[1].curriculum?.testNumber).toBe(2);
      const filterArg = examFindSpy.mock.calls[0][0] as Record<string, unknown>;
      expect(filterArg["curriculum.collectionName"]).toBeInstanceOf(RegExp);
      expect(filterArg.status).toBeUndefined();
    });

    it("filters exams by status: published when caller is student", async () => {
      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue({ _id: collectionId, name: "Cam 18" }),
      } as never);

      const examFindSpy = vi.spyOn(ExamModel, "find").mockReturnValue({
        select: vi.fn().mockReturnValue({
          lean: vi.fn().mockReturnValue({
            exec: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as never);

      await getCollectionDetail(collectionId, "student-1", "student");
      const filterArg = examFindSpy.mock.calls[0][0] as Record<string, unknown>;
      expect(filterArg.status).toBe("published");
    });

    it("throws NotFoundError when collection does not exist", async () => {
      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue(null),
      } as never);

      await expect(getCollectionDetail("not_found", teacherId, "teacher")).rejects.toThrow(
        NotFoundError
      );
    });
  });

  describe("updateCollection", () => {
    it("cascades name change case-insensitively and normalizes bannerUrl", async () => {
      const mockCol = {
        _id: collectionId,
        name: "Old Collection Name",
        createdBy: new mongoose.Types.ObjectId(teacherId),
        save: vi.fn().mockResolvedValue(undefined),
      };

      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue(mockCol),
      } as never);

      vi.spyOn(CollectionModel, "findOne").mockReturnValue({
        exec: vi.fn().mockResolvedValue(null),
      } as never);

      const updateExamsSpy = vi.spyOn(ExamModel, "updateMany").mockReturnValue({
        exec: vi.fn().mockResolvedValue({ modifiedCount: 3 }),
      } as never);

      const key = "uploads/image/2026/10/new-banner.png";
      const res = await updateCollection(
        collectionId,
        {
          name: "New Collection Name",
          bannerUrl: `${env.PUBLIC_MEDIA_URL}/${key}?X-Amz-Signature=exp`,
        },
        teacherId,
        "teacher"
      );

      expect(res.name).toBe("New Collection Name");
      expect(res.bannerUrl).toBe(`${env.PUBLIC_MEDIA_URL.replace(/\/+$/, "")}/${key}`);
      const filterArg = updateExamsSpy.mock.calls[0][0] as Record<string, unknown>;
      expect(filterArg["curriculum.collectionName"]).toBeInstanceOf(RegExp);
      expect((filterArg["curriculum.collectionName"] as RegExp).test("old collection name")).toBe(
        true
      );
      expect(mockCol.save).toHaveBeenCalled();
    });

    it("forbids non-owner teacher from updating collection", async () => {
      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue({
          _id: collectionId,
          name: "Collection A",
          createdBy: new mongoose.Types.ObjectId(teacherId),
        }),
      } as never);

      await expect(
        updateCollection(collectionId, { name: "Hijacked" }, otherTeacherId, "teacher")
      ).rejects.toThrow(ForbiddenError);
    });

    it("prevents assigning parent to itself", async () => {
      const mockCol = {
        _id: collectionId,
        name: "Collection A",
        createdBy: new mongoose.Types.ObjectId(teacherId),
      };

      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue(mockCol),
      } as never);

      await expect(
        updateCollection(collectionId, { parentId: collectionId }, teacherId, "teacher")
      ).rejects.toThrow(BadRequestError);
    });

    it("forbids teacher from moving own collection under another teacher's parentId, allows admin", async () => {
      const foreignParentId = new mongoose.Types.ObjectId();
      const saveSpy = vi.fn().mockResolvedValue(undefined);
      const mockCol = {
        _id: collectionId,
        name: "Collection A",
        parentId: null as mongoose.Types.ObjectId | null,
        createdBy: new mongoose.Types.ObjectId(teacherId),
        save: saveSpy,
      };
      const foreignParent = {
        _id: foreignParentId,
        name: "Teacher B Root",
        parentId: null,
        createdBy: new mongoose.Types.ObjectId(otherTeacherId),
      };

      vi.spyOn(CollectionModel, "exists").mockReturnValue({
        exec: vi.fn().mockResolvedValue(null),
      } as never);
      vi.spyOn(CollectionModel, "findById")
        .mockReturnValueOnce({ exec: vi.fn().mockResolvedValue(mockCol) } as never)
        .mockReturnValueOnce({ exec: vi.fn().mockResolvedValue(foreignParent) } as never)
        .mockReturnValueOnce({ exec: vi.fn().mockResolvedValue(mockCol) } as never)
        .mockReturnValueOnce({ exec: vi.fn().mockResolvedValue(foreignParent) } as never);

      await expect(
        updateCollection(
          collectionId,
          { parentId: foreignParentId.toString() },
          teacherId,
          "teacher"
        )
      ).rejects.toThrow(ForbiddenError);
      expect(saveSpy).not.toHaveBeenCalled();

      const updated = await updateCollection(
        collectionId,
        { parentId: foreignParentId.toString() },
        adminId,
        "admin"
      );
      expect(updated.parentId).toEqual(foreignParentId);
      expect(saveSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("deleteCollection", () => {
    it("promotes children to root, unlinks exams case-insensitively and deletes collection doc", async () => {
      const mockCol = {
        _id: collectionId,
        name: "Collection To Delete",
        createdBy: new mongoose.Types.ObjectId(teacherId),
      };

      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue(mockCol),
      } as never);

      const updateColSpy = vi.spyOn(CollectionModel, "updateMany").mockReturnValue({
        exec: vi.fn().mockResolvedValue({ modifiedCount: 2 }),
      } as never);

      const updateExamsSpy = vi.spyOn(ExamModel, "updateMany").mockReturnValue({
        exec: vi.fn().mockResolvedValue({ modifiedCount: 5 }),
      } as never);

      const deleteColSpy = vi.spyOn(CollectionModel, "deleteOne").mockReturnValue({
        exec: vi.fn().mockResolvedValue({ deletedCount: 1 }),
      } as never);

      const res = await deleteCollection(collectionId, teacherId, "teacher");
      expect(res.id).toBe(collectionId);
      expect(updateColSpy).toHaveBeenCalledWith(
        { parentId: collectionId },
        { $set: { parentId: null } }
      );
      const filterArg = updateExamsSpy.mock.calls[0][0] as Record<string, unknown>;
      expect(filterArg["curriculum.collectionName"]).toBeInstanceOf(RegExp);
      expect(deleteColSpy).toHaveBeenCalledWith({ _id: collectionId });
    });

    it("forbids non-owner teacher from deleting collection, allows admin", async () => {
      const mockCol = {
        _id: collectionId,
        name: "Protected",
        createdBy: new mongoose.Types.ObjectId(teacherId),
      };
      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue(mockCol),
      } as never);

      await expect(deleteCollection(collectionId, otherTeacherId, "teacher")).rejects.toThrow(
        ForbiddenError
      );

      vi.spyOn(CollectionModel, "updateMany").mockReturnValue({
        exec: vi.fn().mockResolvedValue({ modifiedCount: 0 }),
      } as never);
      vi.spyOn(ExamModel, "updateMany").mockReturnValue({
        exec: vi.fn().mockResolvedValue({ modifiedCount: 0 }),
      } as never);
      vi.spyOn(CollectionModel, "deleteOne").mockReturnValue({
        exec: vi.fn().mockResolvedValue({ deletedCount: 1 }),
      } as never);

      const res = await deleteCollection(collectionId, adminId, "admin");
      expect(res.id).toBe(collectionId);
    });
  });

  describe("addExamsToCollection", () => {
    const exam1 = new mongoose.Types.ObjectId().toString();
    const exam2 = new mongoose.Types.ObjectId().toString();

    it("bulk updates curriculum for owned exams", async () => {
      const mockCol = {
        _id: collectionId,
        name: "Cambridge IELTS 18",
        createdBy: new mongoose.Types.ObjectId(teacherId),
      };

      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue(mockCol),
      } as never);

      vi.spyOn(CollectionModel, "exists").mockReturnValue({
        exec: vi.fn().mockResolvedValue(null),
      } as never);

      mockExamOwnershipFind([exam1, exam2], teacherId);

      const bulkWriteSpy = vi.spyOn(ExamModel, "bulkWrite").mockResolvedValue({
        modifiedCount: 2,
      } as never);

      const res = await addExamsToCollection(
        collectionId,
        {
          examIds: [exam1, exam2],
          testNumber: 1,
          part: 1,
        },
        teacherId,
        "teacher"
      );

      expect(res.count).toBe(2);
      expect(bulkWriteSpy).toHaveBeenCalled();
    });

    it("forbids adding another teacher's exam to own collection", async () => {
      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue({
          _id: collectionId,
          name: "My Col",
          createdBy: new mongoose.Types.ObjectId(teacherId),
        }),
      } as never);
      vi.spyOn(CollectionModel, "exists").mockReturnValue({
        exec: vi.fn().mockResolvedValue(null),
      } as never);
      mockExamOwnershipFind([exam1], otherTeacherId);
      const bulkSpy = vi.spyOn(ExamModel, "bulkWrite");

      await expect(
        addExamsToCollection(collectionId, { examIds: [exam1] }, teacherId, "teacher")
      ).rejects.toThrow(ForbiddenError);
      expect(bulkSpy).not.toHaveBeenCalled();
    });

    it("throws ConflictError if collection already has child collections", async () => {
      const mockCol = {
        _id: collectionId,
        name: "Cambridge Root",
        createdBy: new mongoose.Types.ObjectId(teacherId),
      };

      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue(mockCol),
      } as never);

      vi.spyOn(CollectionModel, "exists").mockReturnValue({
        exec: vi.fn().mockResolvedValue({ _id: "child1" }),
      } as never);

      await expect(
        addExamsToCollection(
          collectionId,
          {
            examIds: [exam1],
          },
          teacherId,
          "teacher"
        )
      ).rejects.toThrow(ConflictError);
    });
  });

  describe("reorderExamsInCollection", () => {
    const ex1 = new mongoose.Types.ObjectId().toString();
    const ex2 = new mongoose.Types.ObjectId().toString();

    it("performs bulkWrite to reorder owned exams case-insensitively", async () => {
      const mockCol = {
        _id: collectionId,
        name: "Cambridge IELTS 18",
        createdBy: new mongoose.Types.ObjectId(teacherId),
      };

      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue(mockCol),
      } as never);

      mockExamOwnershipFind([ex1, ex2], teacherId);

      const bulkWriteSpy = vi.spyOn(ExamModel, "bulkWrite").mockResolvedValue({
        modifiedCount: 2,
      } as never);

      const res = await reorderExamsInCollection(
        collectionId,
        {
          items: [
            { examId: ex1, testNumber: 1, orderIndex: 0 },
            { examId: ex2, testNumber: 1, orderIndex: 1 },
          ],
        },
        teacherId,
        "teacher"
      );

      expect(res.count).toBe(2);
      expect(bulkWriteSpy).toHaveBeenCalled();
      const firstFilter = (
        bulkWriteSpy.mock.calls[0][0] as Array<{ updateOne: { filter: Record<string, unknown> } }>
      )[0].updateOne.filter;
      expect(firstFilter["curriculum.collectionName"]).toBeInstanceOf(RegExp);
    });

    it("forbids non-owner teacher from reordering", async () => {
      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue({
          _id: collectionId,
          name: "Cam",
          createdBy: new mongoose.Types.ObjectId(teacherId),
        }),
      } as never);

      await expect(
        reorderExamsInCollection(
          collectionId,
          { items: [{ examId: ex1, testNumber: 1, orderIndex: 0 }] },
          otherTeacherId,
          "teacher"
        )
      ).rejects.toThrow(ForbiddenError);
    });
  });

  describe("removeExamFromCollection", () => {
    it("sets curriculum.collectionName to null for owned collection & exam", async () => {
      const mockCol = {
        _id: collectionId,
        name: "Cambridge IELTS 18",
        createdBy: new mongoose.Types.ObjectId(teacherId),
      };
      const examId = new mongoose.Types.ObjectId();
      const mockExam = {
        _id: examId,
        title: "Test Exam",
        createdBy: new mongoose.Types.ObjectId(teacherId),
      };

      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue(mockCol),
      } as never);

      vi.spyOn(ExamModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue(mockExam),
      } as never);

      const updateOneSpy = vi.spyOn(ExamModel, "updateOne").mockReturnValue({
        exec: vi.fn().mockResolvedValue({ modifiedCount: 1 }),
      } as never);

      const res = await removeExamFromCollection(
        collectionId,
        examId.toString(),
        teacherId,
        "teacher"
      );

      expect(res.examId).toBe(examId.toString());
      expect(updateOneSpy).toHaveBeenCalledWith(
        { _id: examId },
        { $set: { "curriculum.collectionName": null } }
      );
    });

    it("forbids removing another teacher's exam", async () => {
      const examId = new mongoose.Types.ObjectId();
      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue({
          _id: collectionId,
          name: "Cam",
          createdBy: new mongoose.Types.ObjectId(teacherId),
        }),
      } as never);
      vi.spyOn(ExamModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue({
          _id: examId,
          createdBy: new mongoose.Types.ObjectId(otherTeacherId),
        }),
      } as never);

      await expect(
        removeExamFromCollection(collectionId, examId.toString(), teacherId, "teacher")
      ).rejects.toThrow(ForbiddenError);
    });
  });

  describe("updateExamInCollection", () => {
    it("updates testNumber and part for owned collection & exam", async () => {
      const mockCol = {
        _id: collectionId,
        name: "Cambridge IELTS 18",
        createdBy: new mongoose.Types.ObjectId(teacherId),
      };
      const examId = new mongoose.Types.ObjectId();
      const mockExam = {
        _id: examId,
        title: "Test Exam",
        createdBy: new mongoose.Types.ObjectId(teacherId),
      };

      vi.spyOn(CollectionModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue(mockCol),
      } as never);

      vi.spyOn(ExamModel, "findById").mockReturnValue({
        exec: vi.fn().mockResolvedValue(mockExam),
      } as never);

      const updateOneSpy = vi.spyOn(ExamModel, "updateOne").mockReturnValue({
        exec: vi.fn().mockResolvedValue({ modifiedCount: 1 }),
      } as never);

      const res = await updateExamInCollection(
        collectionId,
        examId.toString(),
        { testNumber: 3, part: 2, orderIndex: 4 },
        teacherId,
        "teacher"
      );

      expect(res.examId).toBe(examId.toString());
      expect(updateOneSpy).toHaveBeenCalledWith(
        { _id: examId },
        {
          $set: {
            "curriculum.testNumber": 3,
            "curriculum.part": 2,
            "curriculum.orderIndex": 4,
          },
        }
      );
    });
  });

  describe("moveExamsToCollection", () => {
    const sourceId = new mongoose.Types.ObjectId().toString();
    const targetId = new mongoose.Types.ObjectId().toString();
    const examId = new mongoose.Types.ObjectId().toString();

    it("forbids moving when target collection belongs to another teacher", async () => {
      vi.spyOn(CollectionModel, "findById")
        .mockReturnValueOnce({
          exec: vi.fn().mockResolvedValue({
            _id: sourceId,
            name: "Source",
            createdBy: new mongoose.Types.ObjectId(teacherId),
          }),
        } as never)
        .mockReturnValueOnce({
          exec: vi.fn().mockResolvedValue({
            _id: targetId,
            name: "Foreign Target",
            createdBy: new mongoose.Types.ObjectId(otherTeacherId),
          }),
        } as never);

      await expect(
        moveExamsToCollection(
          sourceId,
          { targetCollectionId: targetId, examIds: [examId] },
          teacherId,
          "teacher"
        )
      ).rejects.toThrow(ForbiddenError);
    });

    it("moves owned exams between owned collections using case-insensitive source filter", async () => {
      vi.spyOn(CollectionModel, "findById")
        .mockReturnValueOnce({
          exec: vi.fn().mockResolvedValue({
            _id: sourceId,
            name: "Source",
            createdBy: new mongoose.Types.ObjectId(teacherId),
          }),
        } as never)
        .mockReturnValueOnce({
          exec: vi.fn().mockResolvedValue({
            _id: targetId,
            name: "Target",
            createdBy: new mongoose.Types.ObjectId(teacherId),
          }),
        } as never);
      vi.spyOn(CollectionModel, "exists").mockReturnValue({
        exec: vi.fn().mockResolvedValue(null),
      } as never);
      mockExamOwnershipFind([examId], teacherId);

      const updateSpy = vi.spyOn(ExamModel, "updateMany").mockReturnValue({
        exec: vi.fn().mockResolvedValue({ modifiedCount: 1 }),
      } as never);

      const res = await moveExamsToCollection(
        sourceId,
        { targetCollectionId: targetId, examIds: [examId] },
        teacherId,
        "teacher"
      );

      expect(res.count).toBe(1);
      const filterArg = updateSpy.mock.calls[0][0] as Record<string, unknown>;
      expect(filterArg["curriculum.collectionName"]).toBeInstanceOf(RegExp);
    });
  });
});
