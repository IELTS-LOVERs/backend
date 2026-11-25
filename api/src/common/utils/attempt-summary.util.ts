export interface PartLabelSection {
  skill?: string;
  part?: number;
}

/**
 * Formats concise part/passage/task labels for display in submission lists
 * and student progress tables (e.g. ["Passage 2"], ["Part 1"], ["Full Reading"]).
 */
export function buildExamPartLabels(
  sections?: PartLabelSection[] | null,
  fallbackPart?: number | null
): string[] {
  const list = Array.isArray(sections) ? sections : [];
  if (list.length === 0) {
    return typeof fallbackPart === "number" ? [`Part ${fallbackPart}`] : [];
  }

  const bySkill = new Map<string, number[]>();
  for (const s of list) {
    if (!s.skill || typeof s.part !== "number") continue;
    const arr = bySkill.get(s.skill) ?? [];
    if (!arr.includes(s.part)) arr.push(s.part);
    bySkill.set(s.skill, arr);
  }

  if (bySkill.size === 1) {
    const [[skill, parts]] = [...bySkill.entries()];
    parts.sort((a, b) => a - b);
    if (skill === "reading") {
      if (parts.length >= 3) return ["Full Reading (3 Passages)"];
      return parts.map((p) => `Passage ${p}`);
    }
    if (skill === "listening") {
      if (parts.length >= 4) return ["Full Listening (4 Parts)"];
      return parts.map((p) => `Part ${p}`);
    }
    if (skill === "writing") {
      if (parts.length >= 2) return ["Full Writing (Task 1 & 2)"];
      return parts.map((p) => `Task ${p}`);
    }
  }

  return ["Full Test"];
}
