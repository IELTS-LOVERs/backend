import { z } from "zod";
import {
  collectRichDocMediaIds,
  RICH_COLOR_PALETTE,
  RichDocSchema,
} from "../rich-text/rich-doc.validation.js";

export { collectRichDocMediaIds, RICH_COLOR_PALETTE, RichDocSchema };

const SkillEnum = z.enum(["listening", "reading", "writing", "speaking"]);
export const ExamPurposeEnum = z.enum(["standard", "placement"]);

export const WRITING_TASK1_TYPES = [
  "dynamic",
  "static",
  "maps",
  "process",
  "rare",
] as const;

export const WRITING_TASK2_TYPES = [
  "opinion",
  "discussion",
  "two_part_questions",
] as const;

const WRITING_TASK1_TYPE_SET = new Set<string>(WRITING_TASK1_TYPES);
const WRITING_TASK2_TYPE_SET = new Set<string>(WRITING_TASK2_TYPES);

export const WritingTaskTypeEnum = z.enum([
  ...WRITING_TASK1_TYPES,
  ...WRITING_TASK2_TYPES,
]);

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

const objectIdSchema = z
  .string()
  .trim()
  .regex(OBJECT_ID_REGEX, "ID không hợp lệ");

const optionalObjectIdSchema = z
  .string()
  .refine(
    (value) => value === "" || OBJECT_ID_REGEX.test(value),
    "ID không hợp lệ"
  )
  .nullable()
  .optional();

const optionalMediaIdSchema = z
  .string()
  .refine(
    (value) => value === "" || OBJECT_ID_REGEX.test(value),
    "ID media không hợp lệ"
  )
  .nullable()
  .optional();

export const QuestionGroupTypeEnum = z.enum([
  "multiple_choice_single",
  "multiple_choice_multiple",
  "true_false_not_given",
  "yes_no_not_given",
  "matching_headings",
  "matching_information",
  "matching_features",
  "matching_sentence_endings",
  "sentence_completion",
  "note_completion",
  "table_completion",
  "summary_completion",
  "summary_completion_options",
  "form_completion",
  "flow_chart_completion",
  "map_labelling",
  "diagram_labelling",
  "short_answer",
  "writing_task_1",
  "writing_task_2",
  "speaking_part_1",
  "speaking_part_2",
  "speaking_part_3",
]);

// === Rich text (ProseMirror JSON) ===
// Defined in `../rich-text/rich-doc.validation.ts` and re-exported above.

export const QuestionGroupConfigObjectSchema = z.object({
  options: z.array(z.object({ id: z.string(), text: z.string() })).optional(),
  maxSelections: z.number().int().min(1).optional(),
  headingsPool: z.array(z.object({ id: z.string(), text: z.string() })).optional(),
  paragraphLabels: z.array(z.string()).optional(),
  featuresPool: z.array(z.object({ id: z.string(), text: z.string() })).optional(),
  endingsPool: z.array(z.object({ id: z.string(), text: z.string() })).optional(),
  allowReuse: z.boolean().optional(),
  allowChangeAnswer: z.boolean().optional(),
  template: z.string().optional(),
  templateDoc: RichDocSchema.optional().nullable(),
  maxWords: z.number().int().min(1).optional(),
  allowNumbers: z.boolean().optional(),
  wordLimitText: z.string().optional(),
  optionsPool: z.array(z.object({ id: z.string(), text: z.string() })).optional(),
  imageMediaId: z.string().nullish(),
  labels: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        xPercent: z.number().optional(),
        yPercent: z.number().optional(),
      })
    )
    .optional(),
  minWords: z.number().int().min(1).optional(),
  writingTaskType: WritingTaskTypeEnum.optional().nullable(),
  sampleAnswer: z.string().optional(),
  sampleAnswerDoc: RichDocSchema.optional().nullable(),
  sampleAnswerImageMediaId: optionalMediaIdSchema,
  sampleVisibility: z.enum(["after_submit", "during_practice", "hidden"]).optional(),
  bandDescriptors: z.string().optional(),
  topics: z
    .array(
      z.object({
        topicName: z.string(),
        questions: z.array(z.string()),
      })
    )
    .optional(),
  cueCard: z.string().optional(),
  bulletPoints: z.array(z.string()).optional(),
  prepTimeSeconds: z.number().int().min(15).max(120).optional().nullable(),
  speakTimeSeconds: z.number().int().min(30).max(180).optional().nullable(),
  answerTimeSeconds: z.number().int().min(10).max(180).optional().nullable(),
  introAudioMediaId: objectIdSchema.optional().nullable(),
  questions: z.array(z.string()).optional(),
});

export const QuestionGroupConfigSchema = QuestionGroupConfigObjectSchema.default({});

export const SpeakingSentenceTimingSchema = z
  .object({
    start: z.number().min(0),
    end: z.number().min(0),
  })
  .refine((timing) => timing.end >= timing.start, {
    message: "Thời điểm kết thúc phải lớn hơn hoặc bằng thời điểm bắt đầu.",
  });

export const SpeakingSupportBuilderSchema = z.object({
  directAnswer: z.string().max(500).optional().nullable(),
  reason: z.string().max(500).optional().nullable(),
  example: z.string().max(500).optional().nullable(),
  conclusion: z.string().max(500).optional().nullable(),
});

export const SpeakingSupportSchema = z.object({
  sampleAnswerText: z.string().max(3000).optional().nullable(),
  sampleAnswerDoc: RichDocSchema.optional().nullable(),
  sampleAnswerAudioMediaId: objectIdSchema.optional().nullable(),
  sampleSentenceTimings: z.array(SpeakingSentenceTimingSchema).max(200).optional().nullable(),
  builder: SpeakingSupportBuilderSchema.optional().nullable(),
  suggestedVocabulary: z
    .array(z.string().trim().min(1).max(60))
    .max(12)
    .optional()
    .nullable(),
});

const QuestionItemInputSchema = z.object({
  _id: z.string().optional().nullable(),
  questionNumber: z.number().int().min(1),
  prompt: z.string().default(""),
  promptDoc: RichDocSchema.optional().nullable(),
  acceptedAnswers: z.array(z.string()).default([]),
  points: z.number().int("Điểm phải là số nguyên").min(1).max(10).default(1),
  explanation: z.string().optional().nullable(),
  explanationDoc: RichDocSchema.optional().nullable(),
  mediaIds: z.array(z.string()).optional(),
  speakingSupport: SpeakingSupportSchema.optional().nullable(),
});

const QuestionGroupInputSchema = z
  .object({
    _id: z.string().optional().nullable(),
    groupType: QuestionGroupTypeEnum,
    instructions: z.string().default(""),
    instructionsDoc: RichDocSchema.optional().nullable(),
    config: QuestionGroupConfigSchema,
    questions: z.array(QuestionItemInputSchema).default([]),
  })
  .superRefine((group, ctx) => {
    const writingTaskType = group.config?.writingTaskType;
    if (writingTaskType === undefined || writingTaskType === null) {
      return;
    }
    if (
      group.groupType === "writing_task_1" &&
      !WRITING_TASK1_TYPE_SET.has(writingTaskType)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["config", "writingTaskType"],
        message: "Dạng bài Writing Task 1 không hợp lệ.",
      });
    } else if (
      group.groupType === "writing_task_2" &&
      !WRITING_TASK2_TYPE_SET.has(writingTaskType)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["config", "writingTaskType"],
        message: "Dạng bài Writing Task 2 không hợp lệ.",
      });
    }
  });

const ExamSectionInputSchema = z
  .object({
    _id: z.string().optional().nullable(),
    skill: SkillEnum,
    part: z.number().int().min(1).max(4),
    title: z.string().optional().default(""),
    instructions: z.string().optional().nullable(),
    instructionsDoc: RichDocSchema.optional().nullable(),
    passageText: z.string().optional().nullable(),
    passageDoc: RichDocSchema.optional().nullable(),
    transcript: z.string().optional().nullable(),
    audioIntroEndSeconds: z.number().min(0).max(600).optional().nullable(),
    mediaIds: z.array(z.string()).optional(),
    questionGroups: z.array(QuestionGroupInputSchema).optional().default([]),
  })
  .superRefine((section, ctx) => {
    if (section.skill === "speaking") {
      if (section.part < 1 || section.part > 3) {
        ctx.addIssue({
          code: "custom",
          path: ["part"],
          message: "Phần thi Speaking chỉ hỗ trợ Part 1 đến Part 3.",
        });
      }
      const expectedGroupType = `speaking_part_${section.part}`;
      (section.questionGroups ?? []).forEach((group, idx) => {
        if (group.groupType !== expectedGroupType) {
          ctx.addIssue({
            code: "custom",
            path: ["questionGroups", idx, "groupType"],
            message: `Speaking Part ${section.part} chỉ cho phép nhóm câu hỏi ${expectedGroupType}.`,
          });
        }
      });
    } else {
      (section.questionGroups ?? []).forEach((group, idx) => {
        if (group.groupType.startsWith("speaking_part_")) {
          ctx.addIssue({
            code: "custom",
            path: ["questionGroups", idx, "groupType"],
            message: "Nhóm câu hỏi Speaking không thể nằm trong kỹ năng khác.",
          });
        }
      });
    }
  });

export const CurriculumSchema = z.object({
  collectionName: z.string().trim().max(120).optional().nullable(),
  testNumber: z.number().int().min(1).optional().nullable(),
  part: z.number().int().min(1).max(4).optional().nullable(),
  orderIndex: z.number().int().min(0).optional().nullable(),
  // Deprecated alias for backwards compatibility
  partOrPassage: z.number().int().min(1).optional().nullable(),
  skill: SkillEnum.optional().nullable(),
});

export const VocabularyPartOfSpeechEnum = z.enum([
  "noun",
  "verb",
  "adjective",
  "adverb",
  "phrase",
  "phrasal_verb",
  "idiom",
  "preposition",
  "conjunction",
  "other",
]);

export const VocabularyItemSchema = z.object({
  _id: z.string().optional().nullable(),
  word: z.string().trim().min(1, "Từ vựng không được để trống").max(120),
  phonetic: z.string().trim().max(120).optional().nullable(),
  partOfSpeech: VocabularyPartOfSpeechEnum.optional().nullable(),
  meaning: z.string().trim().min(1, "Nghĩa không được để trống").max(500),
  meaningEn: z.string().trim().max(500).optional().nullable(),
  contextSentence: z.string().trim().max(1000).optional().nullable(),
  examples: z.array(z.string().trim().min(1).max(300)).max(5).optional().nullable(),
  synonyms: z.array(z.string().trim().min(1).max(60)).max(10).optional().nullable(),
  antonyms: z.array(z.string().trim().min(1).max(60)).max(10).optional().nullable(),
  audioMediaId: optionalMediaIdSchema,
  imageMediaId: optionalMediaIdSchema,
});

export const BandThresholdSchema = z.object({
  minRaw: z.number().int().min(0).max(40),
  band: z.number().min(0).max(9),
});

export const BandConversionSchema = z.object({
  mode: z.enum(["auto", "custom"]),
  readingType: z.enum(["academic", "general"]).default("academic"),
  listeningThresholds: z.array(BandThresholdSchema).max(30).optional(),
  readingThresholds: z.array(BandThresholdSchema).max(30).optional(),
});

const httpUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .regex(/^https?:\/\//i, "URL phải bắt đầu bằng http:// hoặc https://");

export const PostSubmissionResourcesSchema = z.object({
  solutionVideoUrl: httpUrlSchema.optional().nullable(),
  solutionDocumentUrl: httpUrlSchema.optional().nullable(),
  solutionDocumentMediaId: optionalMediaIdSchema,
  solutionNotes: z.string().max(5000).optional().nullable(),
  solutionNotesDoc: RichDocSchema.optional().nullable(),
  vocabularyItems: z.array(VocabularyItemSchema).max(100).optional().default([]),
});

const TopicTagSchema = z
  .string()
  .transform((value) => value.trim().toLowerCase().replace(/\s+/g, " "))
  .pipe(
    z
      .string()
      .min(1, "Chủ đề không được để trống")
      .max(40, "Mỗi chủ đề tối đa 40 ký tự")
  );

export const TopicTagsSchema = z
  .array(TopicTagSchema)
  .max(10, "Tối đa 10 chủ đề")
  .transform((tags) => Array.from(new Set(tags)));

export const WritingDisciplineSchema = z.object({
  blockClipboard: z.boolean().optional(),
  timeLimitMinutes: z.number().int().min(5).max(120).optional(),
});

const intelligenceMetadata = {
  difficulty: z.enum(["foundation", "intermediate", "advanced"]).nullable().optional(),
  targetBandRange: z.object({ min: z.number().min(0).max(9), max: z.number().min(0).max(9) })
    .refine(({ min, max }) => min <= max, { message: "Khoảng Band mục tiêu không hợp lệ." })
    .nullable().optional(),
};

export const CreateExamSchema = z.object({
  body: z
    .object({
      ...intelligenceMetadata,
      title: z.string().min(3, "Tiêu đề tối thiểu 3 ký tự"),
      description: z.string().optional().nullable(),
      bannerUrl: z.string().optional().nullable(),
      kind: z.enum(["practice", "mock"]).optional(),
      purpose: ExamPurposeEnum.optional(),
      discussionEnabled: z.boolean().optional(),
      scoringMode: z.enum(["band", "raw"]).optional(),
      bandConversion: BandConversionSchema.optional().nullable(),
      disableTextSelection: z.boolean().optional(),
      listeningAudioMediaId: optionalMediaIdSchema,
      isPremium: z.boolean().optional(),
      type: z.enum(["practice", "mock"]).optional(), // backwards compat alias
      curriculum: CurriculumSchema.optional().nullable(),
      topicTags: TopicTagsSchema.optional().nullable(),
      writingDiscipline: WritingDisciplineSchema.optional().nullable(),
      postSubmissionResources: PostSubmissionResourcesSchema.optional().nullable(),
      durationMinutes: z.number().int().min(10).max(180).default(60),
      sections: z.array(ExamSectionInputSchema).default([]),
      openAt: z.iso.datetime().optional().nullable(),
      closeAt: z.iso.datetime().optional().nullable(),
    })
    .superRefine((body, ctx) => {
      if ((body.kind ?? body.type) === "practice" && body.purpose === "placement") {
        ctx.addIssue({
          code: "custom",
          path: ["purpose"],
          message: "Đề kiểm tra đầu vào (placement) không thể có loại bài luyện tập (practice).",
        });
      }
    }),
});

export const UpdateExamSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Thiếu ID đề thi"),
  }),
  body: z
    .object({
      ...intelligenceMetadata,
      title: z.string().min(3, "Tiêu đề tối thiểu 3 ký tự").optional(),
      description: z.string().optional().nullable(),
      bannerUrl: z.string().optional().nullable(),
      kind: z.enum(["practice", "mock"]).optional(),
      purpose: ExamPurposeEnum.optional(),
      discussionEnabled: z.boolean().optional(),
      scoringMode: z.enum(["band", "raw"]).optional(),
      bandConversion: BandConversionSchema.optional().nullable(),
      disableTextSelection: z.boolean().optional(),
      listeningAudioMediaId: optionalMediaIdSchema,
      isPremium: z.boolean().optional(),
      type: z.enum(["practice", "mock"]).optional(),
      curriculum: CurriculumSchema.optional().nullable(),
      topicTags: TopicTagsSchema.optional().nullable(),
      writingDiscipline: WritingDisciplineSchema.optional().nullable(),
      postSubmissionResources: PostSubmissionResourcesSchema.optional().nullable(),
      durationMinutes: z.number().int().min(10).max(180).optional(),
      sections: z.array(ExamSectionInputSchema).optional(),
      openAt: z.iso.datetime().optional().nullable(),
      closeAt: z.iso.datetime().optional().nullable(),
    })
    .superRefine((body, ctx) => {
      if ((body.kind ?? body.type) === "practice" && body.purpose === "placement") {
        ctx.addIssue({
          code: "custom",
          path: ["purpose"],
          message: "Đề kiểm tra đầu vào (placement) không thể có loại bài luyện tập (practice).",
        });
      }
    }),
});

export const UpdateExamMetadataSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Thiếu ID đề thi"),
  }),
  body: z
    .object({
      ...intelligenceMetadata,
      title: z.string().min(3, "Tiêu đề tối thiểu 3 ký tự").optional(),
      description: z.string().optional().nullable(),
      bannerUrl: z.string().optional().nullable(),
      kind: z.enum(["practice", "mock"]).optional(),
      purpose: ExamPurposeEnum.optional(),
      discussionEnabled: z.boolean().optional(),
      scoringMode: z.enum(["band", "raw"]).optional(),
      bandConversion: BandConversionSchema.optional().nullable(),
      disableTextSelection: z.boolean().optional(),
      listeningAudioMediaId: optionalMediaIdSchema,
      isPremium: z.boolean().optional(),
      type: z.enum(["practice", "mock"]).optional(),
      curriculum: CurriculumSchema.optional().nullable(),
      topicTags: TopicTagsSchema.optional().nullable(),
      writingDiscipline: WritingDisciplineSchema.optional().nullable(),
      postSubmissionResources: PostSubmissionResourcesSchema.optional().nullable(),
      openAt: z.iso.datetime().optional().nullable(),
      closeAt: z.iso.datetime().optional().nullable(),
    })
    .superRefine((body, ctx) => {
      if ((body.kind ?? body.type) === "practice" && body.purpose === "placement") {
        ctx.addIssue({
          code: "custom",
          path: ["purpose"],
          message: "Đề kiểm tra đầu vào (placement) không thể có loại bài luyện tập (practice).",
        });
      }
    }),
});

export const UpdateExamResourcesSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Thiếu ID đề thi"),
  }),
  body: z.object({
    solutionVideoUrl: httpUrlSchema.optional().nullable(),
    solutionDocumentUrl: httpUrlSchema.optional().nullable(),
    solutionDocumentMediaId: optionalMediaIdSchema,
    solutionNotes: z.string().max(5000).optional().nullable(),
    solutionNotesDoc: RichDocSchema.optional().nullable(),
    vocabularyItems: z.array(VocabularyItemSchema).max(100).optional(),
  }),
});

export const UpdateExamCurriculumSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Thiếu ID đề thi"),
  }),
  body: CurriculumSchema,
});

export const ReorderCurriculumItemSchema = z.object({
  examId: objectIdSchema,
  orderIndex: z.number().int().min(0).max(10000),
  collectionName: z.string().trim().max(120).optional(),
});

export const ReorderCurriculumSchema = z.object({
  body: z.object({
    items: z
      .array(ReorderCurriculumItemSchema)
      .min(1, "Cần ít nhất 1 đề thi để sắp xếp.")
      .max(200, "Tối đa 200 đề thi mỗi lần sắp xếp."),
  }),
});

const FORBIDDEN_LESSON_GROUP_TYPES = new Set<string>([
  "writing_task_1",
  "writing_task_2",
  "speaking_part_1",
  "speaking_part_2",
  "speaking_part_3",
]);

function isObjectiveGroupType(groupType: string): boolean {
  return (
    !FORBIDDEN_LESSON_GROUP_TYPES.has(groupType) &&
    !groupType.startsWith("speaking_part_")
  );
}

const ObjectiveQuestionGroupSchema = QuestionGroupInputSchema.superRefine(
  (group, ctx) => {
    if (!isObjectiveGroupType(group.groupType)) {
      ctx.addIssue({
        code: "custom",
        path: ["groupType"],
        message: "Bài tập trong học liệu chỉ hỗ trợ dạng câu hỏi khách quan.",
      });
    }
    group.questions.forEach((question, index) => {
      const validAnswers = (question.acceptedAnswers ?? []).filter(
        (ans) => ans.trim().length > 0
      );
      if (validAnswers.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["questions", index, "acceptedAnswers"],
          message: "Mỗi câu hỏi bài tập phải có ít nhất 1 đáp án đúng.",
        });
      }
    });
  }
);

function countQuestionsInGroups(groups: Array<{ questions: unknown[] }> | undefined | null): number {
  return (groups ?? []).reduce((sum, group) => sum + group.questions.length, 0);
}

const BLANK_KEY_REGEX = /^b\d{1,3}$/;
const CLOZE_PLACEHOLDER_REGEX = /\{\{([^}]*)\}\}/g;

export const DictationBlankSchema = z.object({
  key: z.string().regex(BLANK_KEY_REGEX, "Mã chỗ trống không hợp lệ (dạng b1, b2...)."),
  acceptedAnswers: z
    .array(z.string().trim().min(1, "Đáp án không được để trống").max(120))
    .min(1, "Mỗi chỗ trống phải có ít nhất 1 đáp án")
    .max(20),
});

export const DictationSegmentSchema = z
  .object({
    _id: z.string().optional().nullable(),
    sectionId: objectIdSchema,
    order: z.number().int().min(0).max(1000),
    speaker: z.string().trim().max(40).optional().nullable(),
    startSec: z.number().min(0).max(7200),
    endSec: z.number().min(0).max(7200),
    clozeText: z.string().min(1, "Nội dung câu không được để trống").max(1000),
    blanks: z.array(DictationBlankSchema).max(10).default([]),
  })
  .superRefine((seg, ctx) => {
    if (seg.endSec <= seg.startSec) {
      ctx.addIssue({
        code: "custom",
        path: ["endSec"],
        message: "Thời điểm kết thúc phải lớn hơn thời điểm bắt đầu.",
      });
    }

    const blankKeys = new Set<string>();
    for (let i = 0; i < seg.blanks.length; i += 1) {
      const key = seg.blanks[i].key;
      if (blankKeys.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["blanks", i, "key"],
          message: `Mã chỗ trống "${key}" bị trùng trong danh sách blanks.`,
        });
      }
      blankKeys.add(key);
    }

    const placeholderKeys = new Set<string>();
    for (const match of seg.clozeText.matchAll(CLOZE_PLACEHOLDER_REGEX)) {
      const key = match[1]?.trim() ?? "";
      if (!BLANK_KEY_REGEX.test(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["clozeText"],
          message: `Placeholder "{{${match[1]}}}" không đúng định dạng {{b1}}.`,
        });
        continue;
      }
      if (placeholderKeys.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["clozeText"],
          message: `Placeholder "{{${key}}}" bị lặp lại trong câu.`,
        });
      }
      placeholderKeys.add(key);

      if (!blankKeys.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["blanks"],
          message: `Thiếu định nghĩa đáp án cho chỗ trống "{{${key}}}".`,
        });
      }
    }

    for (const key of blankKeys) {
      if (!placeholderKeys.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["clozeText"],
          message: `Chỗ trống "${key}" trong blanks không xuất hiện trong clozeText.`,
        });
      }
    }
  });

export const ImageMatchingItemSchema = z.object({
  _id: z.string().optional().nullable(),
  cardId: optionalObjectIdSchema,
  imageMediaId: objectIdSchema,
  acceptedAnswers: z
    .array(z.string().trim().min(1, "Đáp án không được để trống").max(120))
    .min(1, "Mỗi ảnh phải có ít nhất 1 đáp án")
    .max(20),
});

export const SummaryWritingTaskSchema = z
  .object({
    promptDoc: RichDocSchema.optional().nullable(),
    promptText: z.string().max(2000).default(""),
    minWords: z.number().int().min(30).max(300).default(100),
    maxWords: z.number().int().min(30).max(400).default(120),
    outlineHints: z.array(z.string().trim().min(1).max(200)).max(6).default([]),
    targetCardIds: z.array(objectIdSchema).max(15).default([]),
  })
  .superRefine((task, ctx) => {
    if (task.maxWords < task.minWords) {
      ctx.addIssue({
        code: "custom",
        path: ["maxWords"],
        message: "Số từ tối đa phải lớn hơn hoặc bằng số từ tối thiểu.",
      });
    }
  });

export const LessonPreVocabularySchema = z
  .object({
    introDoc: RichDocSchema.optional().nullable(),
    introText: z.string().max(20000).optional().nullable(),
    introImageMediaId: optionalMediaIdSchema,
    cards: z.array(VocabularyItemSchema).max(40).default([]),
    warmupGroups: z.array(ObjectiveQuestionGroupSchema).max(3).optional().nullable(),
  })
  .superRefine((pre, ctx) => {
    if (countQuestionsInGroups(pre.warmupGroups) > 20) {
      ctx.addIssue({
        code: "custom",
        path: ["warmupGroups"],
        message: "Phần warm-up tối đa 20 câu hỏi.",
      });
    }
  });

export const LessonDictationSchema = z.object({
  segments: z.array(DictationSegmentSchema).max(200).default([]),
});

export const LessonMiniReadingSchema = z
  .object({
    passageDoc: RichDocSchema.optional().nullable(),
    passageText: z.string().max(20000).optional().nullable(),
    questionGroups: z.array(ObjectiveQuestionGroupSchema).max(3).default([]),
  })
  .superRefine((mr, ctx) => {
    if (countQuestionsInGroups(mr.questionGroups) > 15) {
      ctx.addIssue({
        code: "custom",
        path: ["questionGroups"],
        message: "Bài đọc ngắn tối đa 15 câu hỏi.",
      });
    }
  });

export const LessonPostVocabularySchema = z
  .object({
    imageMatching: z
      .object({
        showWordBank: z.boolean().default(true),
        items: z.array(ImageMatchingItemSchema).max(20).default([]),
      })
      .optional()
      .nullable(),
    miniReading: LessonMiniReadingSchema.optional().nullable(),
    exerciseGroups: z.array(ObjectiveQuestionGroupSchema).max(4).optional().nullable(),
    summaryWriting: SummaryWritingTaskSchema.optional().nullable(),
  })
  .superRefine((post, ctx) => {
    if (countQuestionsInGroups(post.exerciseGroups) > 30) {
      ctx.addIssue({
        code: "custom",
        path: ["exerciseGroups"],
        message: "Bài tập ôn tập tối đa 30 câu hỏi.",
      });
    }
  });

export const WritingCollocationSchema = z.object({
  _id: z.string().optional().nullable(),
  phrase: z.string().trim().min(1, "Cụm từ không được để trống").max(120),
  meaningVi: z.string().trim().max(300).optional().nullable(),
  example: z.string().trim().max(300).optional().nullable(),
  topic: z.string().trim().max(40).optional().nullable(),
});

export const WritingSupportSchema = z.object({
  collocations: z.array(WritingCollocationSchema).max(80).default([]),
  outlineTips: z
    .object({
      task1: z.array(z.string().trim().min(1).max(300)).max(6).optional(),
      task2: z.array(z.string().trim().min(1).max(300)).max(6).optional(),
    })
    .optional()
    .nullable(),
});

export const LessonContentSchema = z.object({
  preVocabulary: LessonPreVocabularySchema.optional().nullable(),
  dictation: LessonDictationSchema.optional().nullable(),
  postVocabulary: LessonPostVocabularySchema.optional().nullable(),
  writingSupport: WritingSupportSchema.optional().nullable(),
});

export const PracticeFlowSchema = z.object({
  swapStep3And4: z.boolean().optional(),
  listeningIntroEndSeconds: z.number().min(0).max(600).optional().nullable(),
});

export const AudioIntroBySectionItemSchema = z.object({
  sectionId: objectIdSchema,
  seconds: z.number().min(0).max(600).nullable(),
});

export const UpdateExamLessonSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Thiếu ID đề thi"),
  }),
  body: z.object({
    lessonContent: LessonContentSchema.optional().nullable(),
    practiceFlow: PracticeFlowSchema.optional().nullable(),
    audioIntroBySection: z.array(AudioIntroBySectionItemSchema).max(10).optional(),
  }),
});

export const DeleteExamSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Thiếu ID đề thi"),
  }),
  query: z.object({
    force: z
      .enum(["true", "false"])
      .optional()
      .transform((value) => value === "true"),
  }),
});

export const ListExamsSchema = z.object({
  query: z.object({
    status: z.enum(["draft", "published", "closed"]).optional(),
    kind: z.enum(["practice", "mock"]).optional(),
    purpose: ExamPurposeEnum.optional(),
    type: z.enum(["practice", "mock"]).optional(),
    skill: SkillEnum.optional(),
    collectionName: z.string().trim().max(120).optional(),
    hasCollection: z.enum(["true", "false"]).optional(),
    search: z.string().trim().max(200).optional(),
    sort: z
      .enum(["date_desc", "date_asc", "title_asc", "title_desc", "collection_asc"])
      .optional(),
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().positive().max(100).default(20),
  }),
});

export type SpeakingSupportInput = z.infer<typeof SpeakingSupportSchema>;
export type QuestionItemInput = z.infer<typeof QuestionItemInputSchema>;
export type QuestionGroupInput = z.infer<typeof QuestionGroupInputSchema>;
export type ExamSectionInput = z.infer<typeof ExamSectionInputSchema>;
export type CurriculumInput = z.infer<typeof CurriculumSchema>;
export type VocabularyItemInput = z.infer<typeof VocabularyItemSchema>;
export type PostSubmissionResourcesInput = z.infer<typeof PostSubmissionResourcesSchema>;
export type BandConversionInput = z.infer<typeof BandConversionSchema>;
export type CreateExamBody = z.infer<typeof CreateExamSchema>["body"];
export type UpdateExamBody = z.infer<typeof UpdateExamSchema>["body"];
export type UpdateExamMetadataBody = z.infer<typeof UpdateExamMetadataSchema>["body"];
export type UpdateExamResourcesBody = z.infer<typeof UpdateExamResourcesSchema>["body"];
export type UpdateExamCurriculumBody = z.infer<typeof UpdateExamCurriculumSchema>["body"];
export type ReorderCurriculumBody = z.infer<typeof ReorderCurriculumSchema>["body"];
export type WritingDisciplineInput = z.infer<typeof WritingDisciplineSchema>;
export type WritingSupportInput = z.infer<typeof WritingSupportSchema>;
export type LessonContentInput = z.infer<typeof LessonContentSchema>;
export type PracticeFlowInput = z.infer<typeof PracticeFlowSchema>;
export type UpdateExamLessonBody = z.infer<typeof UpdateExamLessonSchema>["body"];
export type ListExamsQuery = z.infer<typeof ListExamsSchema>["query"];
export type DeleteExamQuery = z.infer<typeof DeleteExamSchema>["query"];
