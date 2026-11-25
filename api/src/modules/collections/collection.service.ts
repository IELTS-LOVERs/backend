import { escapeRegExp } from "../../common/utils/escape-regexp.js";
import { assertOwnership } from "../../common/utils/ownership.util.js";
import mongoose, { type Types } from "mongoose";
import { BadRequestError, ConflictError, NotFoundError } from "../../common/errors/AppError.js";
import { env } from "../../config/env.js";
import { mediaKeyFromUrl, normalizeBannerUrl, toStoredBannerUrl } from "../../config/minio.js";
import { ExamModel } from "../exams/exam.model.js";
import { resolveMediaKeyUrl } from "../media/media.service.js";
import {
  CollectionModel,
  type ICollection,
} from "./collection.model.js";
import type {
  AddExamsToCollectionBody,
  CreateCollectionBody,
  ListCollectionsQuery,
  MoveExamsBetweenCollectionsBody,
  ReorderExamsInCollectionBody,
  UpdateCollectionBody,
  UpdateExamInCollectionBody,
} from "./collection.validation.js";


export interface CollectionWithStats {
  _id: string;
  name: string;
  parentId?: string | null;
  description?: string;
  bannerUrl?: string;
  orderIndex: number;
  isPremium?: boolean;
  childCount: number;
  examCount: number;
  readingCount: number;
  listeningCount: number;
  writingCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface CollectionTreeNode {
  _id: string;
  name: string;
  description?: string;
  bannerUrl?: string;
  orderIndex: number;
  isPremium?: boolean;
  examCount: number;
  directExamCount: number;
  readingCount: number;
  listeningCount: number;
  writingCount: number;
  children: Array<{
    _id: string;
    name: string;
    parentId: string;
    description?: string;
    bannerUrl?: string;
    orderIndex: number;
    isPremium?: boolean;
    examCount: number;
    readingCount: number;
    listeningCount: number;
    writingCount: number;
  }>;
}

export interface CollectionDetailResponse {
  collection: ICollection;
  exams: Array<{
    _id: string;
    title: string;
    kind: string;
    scoringMode: string;
    status: string;
    durationMinutes: number;
    sections: Array<{
      _id: unknown;
      skill: string;
      part: number;
      title?: string;
    }>;
    curriculum?: {
      collectionName?: string;
      testNumber?: number;
      part?: number;
      orderIndex?: number;
    };
    createdAt: Date;
    updatedAt: Date;
  }>;
}

function collectionNameExactRegex(name: string): RegExp {
  return new RegExp(`^${escapeRegExp(name.trim())}$`, "i");
}

interface CollectionExamStats {
  totalExams: number;
  readingCount: number;
  listeningCount: number;
  writingCount: number;
}

function buildCollectionStatsMap(
  examStats: Array<{
    _id?: unknown;
    totalExams?: number;
    readingCount?: number;
    listeningCount?: number;
    writingCount?: number;
  }>
): Map<string, CollectionExamStats> {
  const statsMap = new Map<string, CollectionExamStats>();
  for (const stat of examStats) {
    if (!stat._id) continue;
    const key = String(stat._id).trim().toLowerCase();
    if (!key) continue;

    const existing = statsMap.get(key) ?? {
      totalExams: 0,
      readingCount: 0,
      listeningCount: 0,
      writingCount: 0,
    };
    existing.totalExams += stat.totalExams || 0;
    existing.readingCount += stat.readingCount || 0;
    existing.listeningCount += stat.listeningCount || 0;
    existing.writingCount += stat.writingCount || 0;
    statsMap.set(key, existing);
  }
  return statsMap;
}

async function resolveBannerUrl(url: string | null | undefined): Promise<string | undefined> {
  if (!url) return undefined;
  if (env.MINIO_BUCKET_POLICY === "private") {
    const key = mediaKeyFromUrl(url);
    if (key) {
      return await resolveMediaKeyUrl(key);
    }
  }
  return normalizeBannerUrl(url) ?? undefined;
}

async function assertOwnedExams(
  examIds: string[],
  userId: string,
  role: string
): Promise<void> {
  const uniqueIds = Array.from(new Set(examIds));
  if (uniqueIds.length === 0) return;

  for (const id of uniqueIds) {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new BadRequestError("INVALID_EXAM_ID", "ID bài thi không hợp lệ.");
    }
  }

  const exams = await ExamModel.find({
    _id: { $in: uniqueIds.map((id) => new mongoose.Types.ObjectId(id)) },
  })
    .select("_id createdBy")
    .lean()
    .exec();

  if (exams.length !== uniqueIds.length) {
    throw new NotFoundError("Không tìm thấy bài thi.");
  }

  for (const exam of exams) {
    assertOwnership(exam, userId, role);
  }
}

export async function listCollections(
  _userId: string,
  _role: string,
  query: ListCollectionsQuery
): Promise<{
  collections: CollectionWithStats[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}> {
  const filter: Record<string, unknown> = {};

  if (query.search) {
    filter.name = { $regex: new RegExp(escapeRegExp(query.search), "i") };
  }
  if (query.parentId !== undefined) {
    if (query.parentId === "null" || query.parentId === "") {
      filter.parentId = null;
    } else {
      filter.parentId = new mongoose.Types.ObjectId(query.parentId);
    }
  }

  const page = query.page ?? 1;
  const limit = query.limit ?? 50;
  const skip = (page - 1) * limit;

  let findQuery = CollectionModel.find(filter);
  if (typeof (findQuery as { select?: unknown }).select === "function") {
    findQuery = (findQuery as { select: (p: string) => typeof findQuery }).select(
      "_id name parentId description bannerUrl orderIndex isPremium createdAt updatedAt"
    );
  }
  if (typeof (findQuery as { collation?: unknown }).collation === "function") {
    findQuery = (
      findQuery as {
        collation: (opts: { locale: string; numericOrdering: boolean }) => typeof findQuery;
      }
    ).collation({ locale: "vi", numericOrdering: true });
  }

  const [pagedDocs, total] = await Promise.all([
    findQuery
      .sort({ orderIndex: 1, name: 1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean()
      .exec(),

    CollectionModel.countDocuments(filter).exec(),
  ]);

  if (pagedDocs.length === 0) {
    return {
      collections: [],
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

  // Aggregate children count and exam stats for current page
  const docIds = pagedDocs.map((doc) => doc._id);
  const collectionRegexes = pagedDocs.map((doc) => collectionNameExactRegex(doc.name));

  const [childCounts, examStats] = await Promise.all([
    CollectionModel.aggregate([
      { $match: { parentId: { $in: docIds } } },
      { $group: { _id: "$parentId", count: { $sum: 1 } } },
    ]),
    ExamModel.aggregate([
      {
        $match: {
          "curriculum.collectionName": { $in: collectionRegexes },
        },
      },
      {
        $project: {
          collectionName: "$curriculum.collectionName",
          skills: "$sections.skill",
        },
      },
      {
        $group: {
          _id: "$collectionName",
          totalExams: { $sum: 1 },
          readingCount: {
            $sum: { $cond: [{ $in: ["reading", "$skills"] }, 1, 0] },
          },
          listeningCount: {
            $sum: { $cond: [{ $in: ["listening", "$skills"] }, 1, 0] },
          },
          writingCount: {
            $sum: { $cond: [{ $in: ["writing", "$skills"] }, 1, 0] },
          },
        },
      },
    ]),
  ]);

  const childCountMap = new Map<string, number>();
  for (const item of childCounts) {
    childCountMap.set(String(item._id), item.count);
  }

  const statsMap = buildCollectionStatsMap(examStats);

  const collections: CollectionWithStats[] = await Promise.all(
    pagedDocs.map(async (doc) => {
      const stats = statsMap.get(doc.name.trim().toLowerCase()) || {
        totalExams: 0,
        readingCount: 0,
        listeningCount: 0,
        writingCount: 0,
      };

      return {
        _id: String(doc._id),
        name: doc.name,
        parentId: doc.parentId ? String(doc.parentId) : null,
        description: doc.description,
        bannerUrl: await resolveBannerUrl(doc.bannerUrl),
        orderIndex: doc.orderIndex,
        isPremium: Boolean(doc.isPremium),
        childCount: childCountMap.get(String(doc._id)) || 0,
        examCount: stats.totalExams,
        readingCount: stats.readingCount,
        listeningCount: stats.listeningCount,
        writingCount: stats.writingCount,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
      };
    })
  );

  return {
    collections,
    page,
    limit,
    total,
    totalPages: Math.ceil(total / limit) || 1,
  };
}

export async function getCollectionTree(): Promise<CollectionTreeNode[]> {
  let treeQuery = CollectionModel.find({});
  if (typeof (treeQuery as { select?: unknown }).select === "function") {
    treeQuery = (treeQuery as { select: (p: string) => typeof treeQuery }).select(
      "_id name parentId description bannerUrl orderIndex isPremium"
    );
  }
  const allCollections = await treeQuery
    .lean()
    .exec();

  const collator = new Intl.Collator("vi", { numeric: true, sensitivity: "base" });

  // Natural sort
  allCollections.sort((a, b) => {
    if (a.orderIndex !== b.orderIndex) return a.orderIndex - b.orderIndex;
    return collator.compare(a.name, b.name);
  });

  // Collect exam statistics
  const examStats = await ExamModel.aggregate([
    {
      $match: {
        "curriculum.collectionName": { $exists: true, $ne: null },
      },
    },
    {
      $project: {
        collectionName: "$curriculum.collectionName",
        skills: "$sections.skill",
      },
    },
    {
      $group: {
        _id: "$collectionName",
        totalExams: { $sum: 1 },
        readingCount: {
          $sum: { $cond: [{ $in: ["reading", "$skills"] }, 1, 0] },
        },
        listeningCount: {
          $sum: { $cond: [{ $in: ["listening", "$skills"] }, 1, 0] },
        },
        writingCount: {
          $sum: { $cond: [{ $in: ["writing", "$skills"] }, 1, 0] },
        },
      },
    },
  ]);

  const statsMap = buildCollectionStatsMap(examStats);

  const roots: CollectionTreeNode[] = [];
  const childrenByParent = new Map<string, typeof allCollections>();

  for (const col of allCollections) {
    if (col.parentId) {
      const pId = String(col.parentId);
      if (!childrenByParent.has(pId)) childrenByParent.set(pId, []);
      childrenByParent.get(pId)!.push(col);
    }
  }

  for (const root of allCollections) {
    if (!root.parentId) {
      const rootId = String(root._id);
      const rootStats = statsMap.get(root.name.trim().toLowerCase()) || {
        totalExams: 0,
        readingCount: 0,
        listeningCount: 0,
        writingCount: 0,
      };

      const childDocs = childrenByParent.get(rootId) || [];
      const formattedChildren = await Promise.all(
        childDocs.map(async (c) => {
          const cStats = statsMap.get(c.name.trim().toLowerCase()) || {
            totalExams: 0,
            readingCount: 0,
            listeningCount: 0,
            writingCount: 0,
          };
          return {
            _id: String(c._id),
            name: c.name,
            parentId: rootId,
            description: c.description,
            bannerUrl: await resolveBannerUrl(c.bannerUrl),
            orderIndex: c.orderIndex,
            isPremium: Boolean(c.isPremium),
            examCount: cStats.totalExams,
            readingCount: cStats.readingCount,
            listeningCount: cStats.listeningCount,
            writingCount: cStats.writingCount,
          };
        })
      );

      // Sum stats for root = direct + children
      const totalExamCount = rootStats.totalExams + formattedChildren.reduce((acc, c) => acc + c.examCount, 0);
      const totalReadingCount = rootStats.readingCount + formattedChildren.reduce((acc, c) => acc + c.readingCount, 0);
      const totalListeningCount = rootStats.listeningCount + formattedChildren.reduce((acc, c) => acc + c.listeningCount, 0);
      const totalWritingCount = rootStats.writingCount + formattedChildren.reduce((acc, c) => acc + c.writingCount, 0);

      roots.push({
        _id: rootId,
        name: root.name,
        description: root.description,
        bannerUrl: await resolveBannerUrl(root.bannerUrl),
        orderIndex: root.orderIndex,
        isPremium: Boolean(root.isPremium),
        examCount: totalExamCount,
        directExamCount: rootStats.totalExams,
        readingCount: totalReadingCount,
        listeningCount: totalListeningCount,
        writingCount: totalWritingCount,
        children: formattedChildren,
      });
    }
  }

  return roots;
}

export async function getCollectionDetail(
  id: string,
  _userId: string,
  role: string
): Promise<CollectionDetailResponse> {
  const collection = await CollectionModel.findById(id).exec();
  if (!collection) {
    throw new NotFoundError("Không tìm thấy nhóm bộ đề.");
  }

  if (collection.bannerUrl) {
    collection.bannerUrl = await resolveBannerUrl(collection.bannerUrl);
  }

  const examFilter: Record<string, unknown> = {
    "curriculum.collectionName": collectionNameExactRegex(collection.name),
  };
  if (role === "student") {
    examFilter.status = "published";
  }

  const exams = await ExamModel.find(examFilter)
    .select(
      "_id title kind scoringMode status durationMinutes sections._id sections.skill sections.part sections.title curriculum createdAt updatedAt"
    )
    .lean()
    .exec();

  const collator = new Intl.Collator("vi", { numeric: true, sensitivity: "base" });

  // Unified sorting: Test -> orderIndex -> Part -> title
  exams.sort((a, b) => {
    const testA = a.curriculum?.testNumber ?? 9999;
    const testB = b.curriculum?.testNumber ?? 9999;
    if (testA !== testB) return testA - testB;

    const orderA = a.curriculum?.orderIndex ?? 0;
    const orderB = b.curriculum?.orderIndex ?? 0;
    if (orderA !== orderB) return orderA - orderB;

    const partA = a.curriculum?.part ?? 9999;
    const partB = b.curriculum?.part ?? 9999;
    if (partA !== partB) return partA - partB;

    return collator.compare(a.title, b.title);
  });

  const formattedExams = exams.map((exam) => ({
    _id: String(exam._id),
    title: exam.title,
    kind: exam.kind,
    scoringMode: exam.scoringMode,
    status: exam.status,
    durationMinutes: exam.durationMinutes,
    sections: (exam.sections || []).map((sec) => ({
      _id: sec._id,
      skill: sec.skill,
      part: sec.part,
      title: sec.title,
    })),
    curriculum: exam.curriculum,
    createdAt: exam.createdAt,
    updatedAt: exam.updatedAt,
  }));

  return {
    collection,
    exams: formattedExams,
  };
}

export async function createCollection(
  data: CreateCollectionBody,
  userId: string,
  role = "teacher"
): Promise<ICollection> {
  const existing = await CollectionModel.findOne({
    name: { $regex: new RegExp(`^${escapeRegExp(data.name.trim())}$`, "i") },
  }).exec();

  if (existing) {
    throw new ConflictError("COLLECTION_EXISTS", "Tên nhóm bộ đề đã tồn tại.");
  }

  let parentObjectId: Types.ObjectId | null = null;
  if (data.parentId) {
    const parent = await CollectionModel.findById(data.parentId).exec();
    if (!parent) {
      throw new NotFoundError("Không tìm thấy bộ đề cha.");
    }
    assertOwnership(parent, userId, role);
    // Max 2 levels: parent must be root
    if (parent.parentId) {
      throw new BadRequestError("INVALID_PARENT", "Hệ thống chỉ hỗ trợ tối đa 2 cấp bộ đề (Gốc -> Bộ con).");
    }
    parentObjectId = parent._id;
  }

  // Calculate default orderIndex if not given
  let orderIndex = data.orderIndex ?? 0;
  if (data.orderIndex === undefined || data.orderIndex === 0) {
    const lastSibling = await CollectionModel.findOne({ parentId: parentObjectId })
      .sort({ orderIndex: -1 })
      .exec();
    orderIndex = lastSibling ? lastSibling.orderIndex + 1 : 0;
  }

  const created = await CollectionModel.create({
    name: data.name.trim(),
    parentId: parentObjectId,
    description: data.description,
    bannerUrl: toStoredBannerUrl(data.bannerUrl),
    orderIndex,
    isPremium: data.isPremium ?? false,
    createdBy: userId,
  });

  return created;
}

export async function updateCollection(
  id: string,
  data: UpdateCollectionBody,
  userId: string,
  role: string
): Promise<ICollection> {
  const collection = await CollectionModel.findById(id).exec();
  if (!collection) {
    throw new NotFoundError("Không tìm thấy nhóm bộ đề.");
  }
  assertOwnership(collection, userId, role);

  if (data.name && data.name.trim().toLowerCase() !== collection.name.toLowerCase()) {
    const existing = await CollectionModel.findOne({
      _id: { $ne: collection._id },
      name: { $regex: new RegExp(`^${escapeRegExp(data.name.trim())}$`, "i") },
    }).exec();

    if (existing) {
      throw new ConflictError("COLLECTION_EXISTS", "Tên nhóm bộ đề đã tồn tại.");
    }

    const oldName = collection.name;
    const newName = data.name.trim();

    // Cascade rename to linked exams
    await ExamModel.updateMany(
      { "curriculum.collectionName": collectionNameExactRegex(oldName) },
      { $set: { "curriculum.collectionName": newName } }
    ).exec();

    collection.name = newName;
  }

  if (data.parentId !== undefined) {
    if (!data.parentId) {
      collection.parentId = null;
    } else {
      if (String(collection._id) === String(data.parentId)) {
        throw new BadRequestError("INVALID_PARENT", "Bộ đề không thể làm cha của chính mình.");
      }

      // Check if collection currently has children
      const hasChildren = await CollectionModel.exists({ parentId: collection._id }).exec();
      if (hasChildren) {
        throw new BadRequestError("COLLECTION_HAS_CHILDREN", "Bộ đề đang có các bộ con, không thể chuyển thành bộ con của bộ khác.");
      }

      const targetParent = await CollectionModel.findById(data.parentId).exec();
      if (!targetParent) {
        throw new NotFoundError("Không tìm thấy bộ đề cha.");
      }
      assertOwnership(targetParent, userId, role);
      if (targetParent.parentId) {
        throw new BadRequestError("INVALID_PARENT", "Hệ thống chỉ hỗ trợ tối đa 2 cấp bộ đề (Gốc -> Bộ con).");
      }

      collection.parentId = targetParent._id;
    }
  }

  if (data.description !== undefined) {
    collection.description = data.description ?? undefined;
  }
  if (data.bannerUrl !== undefined) {
    collection.bannerUrl = toStoredBannerUrl(data.bannerUrl);
  }
  if (data.orderIndex !== undefined) {
    collection.orderIndex = data.orderIndex;
  }
  if (data.isPremium !== undefined) {
    collection.isPremium = data.isPremium;
  }

  await collection.save();
  return collection;
}

export async function deleteCollection(
  id: string,
  userId: string,
  role: string
): Promise<{ id: string; message: string }> {
  const collection = await CollectionModel.findById(id).exec();
  if (!collection) {
    throw new NotFoundError("Không tìm thấy nhóm bộ đề.");
  }
  assertOwnership(collection, userId, role);

  // Rule 6: Promote children to root if this collection has children
  await CollectionModel.updateMany(
    { parentId: collection._id },
    { $set: { parentId: null } }
  ).exec();

  // Unlink associated exams of this collection
  await ExamModel.updateMany(
    { "curriculum.collectionName": collectionNameExactRegex(collection.name) },
    { $set: { "curriculum.collectionName": null } }
  ).exec();

  await CollectionModel.deleteOne({ _id: collection._id }).exec();

  return { id, message: "Đã xoá nhóm bộ đề thành công." };
}

export async function addExamsToCollection(
  collectionId: string,
  body: AddExamsToCollectionBody,
  userId: string,
  role: string
): Promise<{ count: number; message: string }> {
  const collection = await CollectionModel.findById(collectionId).exec();
  if (!collection) {
    throw new NotFoundError("Không tìm thấy nhóm bộ đề.");
  }
  assertOwnership(collection, userId, role);

  // Rule 3: Do not add exams directly to parent if parent already has children
  const hasChildren = await CollectionModel.exists({ parentId: collection._id }).exec();
  if (hasChildren) {
    throw new ConflictError("COLLECTION_HAS_CHILDREN", "Bộ đề này đã có các bộ đề con. Vui lòng thêm đề thi vào từng bộ đề con.");
  }

  interface ExamItemConfig {
    examId: string;
    testNumber?: number;
    part?: number;
    orderIndex?: number;
  }

  let items: ExamItemConfig[] = [];
  if ("items" in body && Array.isArray(body.items)) {
    items = body.items;
  } else if ("examIds" in body && Array.isArray(body.examIds)) {
    items = body.examIds.map((examId, index) => ({
      examId,
      testNumber: body.testNumber,
      part: body.part,
      orderIndex: body.orderIndex !== undefined ? body.orderIndex + index : index,
    }));
  }

  if (items.length === 0) {
    return { count: 0, message: "Không có đề thi nào để cập nhật." };
  }

  await assertOwnedExams(
    items.map((item) => item.examId),
    userId,
    role
  );

  const bulkOps = items.map((item) => {
    const setFields: Record<string, unknown> = {
      "curriculum.collectionName": collection.name,
    };
    if (item.testNumber !== undefined) {
      setFields["curriculum.testNumber"] = item.testNumber;
    }
    if (item.part !== undefined) {
      setFields["curriculum.part"] = item.part;
    }
    if (item.orderIndex !== undefined) {
      setFields["curriculum.orderIndex"] = item.orderIndex;
    }

    return {
      updateOne: {
        filter: { _id: item.examId },
        update: { $set: setFields },
      },
    };
  });

  const result = await ExamModel.bulkWrite(bulkOps);

  return {
    count: result.modifiedCount,
    message: `Đã thêm ${result.modifiedCount} đề thi vào nhóm bộ đề.`,
  };
}

export async function removeExamFromCollection(
  collectionId: string,
  examId: string,
  userId: string,
  role: string
): Promise<{ examId: string; message: string }> {
  const collection = await CollectionModel.findById(collectionId).exec();
  if (!collection) {
    throw new NotFoundError("Không tìm thấy nhóm bộ đề.");
  }
  assertOwnership(collection, userId, role);

  const exam = await ExamModel.findById(examId).exec();
  if (!exam) {
    throw new NotFoundError("Không tìm thấy bài thi.");
  }
  assertOwnership(exam, userId, role);

  await ExamModel.updateOne(
    { _id: exam._id },
    { $set: { "curriculum.collectionName": null } }
  ).exec();

  return { examId, message: "Đã gỡ bài thi khỏi nhóm bộ đề." };
}

export async function updateExamInCollection(
  collectionId: string,
  examId: string,
  data: UpdateExamInCollectionBody,
  userId: string,
  role: string
): Promise<{ examId: string; message: string }> {
  const collection = await CollectionModel.findById(collectionId).exec();
  if (!collection) {
    throw new NotFoundError("Không tìm thấy nhóm bộ đề.");
  }
  assertOwnership(collection, userId, role);

  const exam = await ExamModel.findById(examId).exec();
  if (!exam) {
    throw new NotFoundError("Không tìm thấy bài thi.");
  }
  assertOwnership(exam, userId, role);

  const setFields: Record<string, unknown> = {};
  if (data.testNumber !== undefined) {
    setFields["curriculum.testNumber"] = data.testNumber;
  }
  if (data.part !== undefined) {
    setFields["curriculum.part"] = data.part;
  }
  if (data.orderIndex !== undefined) {
    setFields["curriculum.orderIndex"] = data.orderIndex;
  }

  if (Object.keys(setFields).length > 0) {
    await ExamModel.updateOne({ _id: exam._id }, { $set: setFields }).exec();
  }

  return { examId, message: "Đã cập nhật vị trí bài thi trong nhóm bộ đề." };
}

export async function reorderExamsInCollection(
  collectionId: string,
  body: ReorderExamsInCollectionBody,
  userId: string,
  role: string
): Promise<{ count: number; message: string }> {
  const collection = await CollectionModel.findById(collectionId).exec();
  if (!collection) {
    throw new NotFoundError("Không tìm thấy nhóm bộ đề.");
  }
  assertOwnership(collection, userId, role);

  if (body.items.length === 0) {
    return { count: 0, message: "Không có đề thi nào để cập nhật." };
  }

  await assertOwnedExams(
    body.items.map((item) => item.examId),
    userId,
    role
  );

  const collectionRegex = collectionNameExactRegex(collection.name);
  const bulkOps = body.items.map((item) => ({
    updateOne: {
      filter: {
        _id: item.examId,
        "curriculum.collectionName": collectionRegex,
      },
      update: {
        $set: {
          "curriculum.testNumber": item.testNumber,
          "curriculum.orderIndex": item.orderIndex,
        },
      },
    },
  }));

  const result = await ExamModel.bulkWrite(bulkOps);

  return {
    count: result.modifiedCount,
    message: `Đã cập nhật thứ tự cho ${result.modifiedCount} đề thi.`,
  };
}

export async function moveExamsToCollection(
  sourceCollectionId: string,
  body: MoveExamsBetweenCollectionsBody,
  userId: string,
  role: string
): Promise<{ count: number; message: string }> {
  if (sourceCollectionId === body.targetCollectionId) {
    throw new BadRequestError("SAME_COLLECTION", "Bộ đề đích phải khác bộ đề nguồn.");
  }

  const [source, target] = await Promise.all([
    CollectionModel.findById(sourceCollectionId).exec(),
    CollectionModel.findById(body.targetCollectionId).exec(),
  ]);

  if (!source) {
    throw new NotFoundError("Không tìm thấy bộ đề nguồn.");
  }
  if (!target) {
    throw new NotFoundError("Không tìm thấy bộ đề đích.");
  }
  assertOwnership(source, userId, role);
  assertOwnership(target, userId, role);

  const targetHasChildren = await CollectionModel.exists({ parentId: target._id }).exec();
  if (targetHasChildren) {
    throw new ConflictError(
      "COLLECTION_HAS_CHILDREN",
      "Bộ đề đích đang có bộ đề con. Hãy chọn một bộ đề con để chuyển đề thi vào."
    );
  }

  const examIds = body.examIds
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));
  if (examIds.length === 0) {
    return { count: 0, message: "Không có đề thi hợp lệ để chuyển." };
  }

  await assertOwnedExams(
    examIds.map((id) => id.toString()),
    userId,
    role
  );

  const result = await ExamModel.updateMany(
    {
      _id: { $in: examIds },
      "curriculum.collectionName": collectionNameExactRegex(source.name),
    },
    {
      $set: { "curriculum.collectionName": target.name },
    }
  ).exec();

  return {
    count: result.modifiedCount,
    message: `Đã chuyển ${result.modifiedCount} đề thi sang "${target.name}".`,
  };
}
