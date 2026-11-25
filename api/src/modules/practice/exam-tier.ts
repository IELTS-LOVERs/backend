import { CollectionModel, type ICollection } from "../collections/collection.model.js";
import type { IExam } from "../exams/exam.model.js";

type CollectionDocLite = Pick<ICollection, "_id" | "name" | "parentId" | "isPremium">;

/**
 * Builds a lookup map of normalized (lowercased, trimmed) collection names
 * that are marked as Premium either directly or through any parent collection.
 */
export async function buildCollectionPremiumMap(
  collectionNames?: string[]
): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>();
  if (collectionNames !== undefined) {
    const hasNamedCollection = collectionNames.some((n) => n && n.trim().length > 0);
    if (!hasNamedCollection) {
      return result;
    }
  }

  const query = CollectionModel.find({});
  const collections =
    typeof (query as { select?: unknown }).select === "function"
      ? await (
          query as { select: (fields: string) => Promise<CollectionDocLite[]> }
        ).select("_id name parentId isPremium")
      : await (query as unknown as Promise<CollectionDocLite[]>);

  if (!Array.isArray(collections) || collections.length === 0) {
    return result;
  }

  const byId = new Map<string, CollectionDocLite>();
  for (const col of collections) {
    if (col?._id) {
      byId.set(col._id.toString(), col);
    }
  }

  const isCollectionPremium = (col: CollectionDocLite): boolean => {
    let current: CollectionDocLite | undefined = col;
    const visited = new Set<string>();
    for (let depth = 0; depth < 6 && current; depth++) {
      if (current.isPremium) return true;
      const parentId = current.parentId ? current.parentId.toString() : "";
      if (!parentId || visited.has(parentId)) break;
      visited.add(parentId);
      current = byId.get(parentId);
    }
    return false;
  };

  for (const col of collections) {
    if (!col?.name) continue;
    if (isCollectionPremium(col)) {
      result.set(col.name.trim().toLowerCase(), true);
    }
  }

  return result;
}

export function isExamPremiumForPractice(
  exam: Pick<IExam, "isPremium" | "curriculum">,
  collectionPremiumMap: Map<string, boolean>
): boolean {
  if (exam.isPremium) return true;
  const colName = exam.curriculum?.collectionName?.trim().toLowerCase();
  if (!colName) return false;
  return collectionPremiumMap.get(colName) === true;
}

export function hasExamPostSubmissionResources(
  exam: Pick<IExam, "postSubmissionResources" | "sections">
): boolean {
  const res = exam.postSubmissionResources;
  if (res) {
    if (res.solutionVideoUrl && res.solutionVideoUrl.trim().length > 0) return true;
    if (res.solutionDocumentUrl && res.solutionDocumentUrl.trim().length > 0) return true;
    if (res.solutionNotes && res.solutionNotes.trim().length > 0) return true;
    if (Array.isArray(res.vocabularyItems) && res.vocabularyItems.length > 0) return true;
  }
  for (const section of exam.sections ?? []) {
    if (section.transcript && section.transcript.trim().length > 0) {
      return true;
    }
    for (const group of section.questionGroups ?? []) {
      const sample = group?.config?.sampleAnswer;
      if (typeof sample === "string" && sample.trim().length > 0) {
        return true;
      }
    }
  }
  return false;
}
