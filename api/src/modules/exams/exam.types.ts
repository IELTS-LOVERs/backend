import type { Types } from "mongoose";
import type { LessonStepKey } from "../../common/utils/lesson-steps.util.js";
import type { CandidateExam, CandidateMediaItem } from "../attempts/attempt.types.js";
import type { SkillType, QuestionGroupType } from "../questions/question.model.js";
import type { SerializedSpeakingSupport } from "./exam.mapper.js";
import type {
  ExamStatus,
  ExamKind,
  ExamPurpose,
  ExamScoringMode,
  IBandConversion,
  IExamCurriculum,
  IExamPostSubmissionResources,
  IExamStats,
  IExamVocabularyItem,
  ILessonContent,
  IPracticeFlow,
  IWritingDiscipline,
  IWritingSupport,
  RichDocValue,
} from "./exam.model.js";

export interface ExamSummary {
  difficulty?: "foundation" | "intermediate" | "advanced";
  targetBandRange?: { min: number; max: number };
  id: string;
  title: string;
  durationMinutes: number;
  status: ExamStatus;
  kind: ExamKind;
  purpose?: ExamPurpose;
  discussionEnabled?: boolean;
  scoringMode: ExamScoringMode;
  bandConversion?: IBandConversion;
  disableTextSelection?: boolean;
  isPremium?: boolean;
  curriculum?: IExamCurriculum;
  topicTags?: string[];
  stats?: IExamStats;
  writingDiscipline?: IWritingDiscipline;
  sectionsCount: number;
  type?: ExamKind;
}

export interface ExamListItem {
  difficulty?: ExamSummary["difficulty"];
  targetBandRange?: ExamSummary["targetBandRange"];
  id: string;
  title: string;
  durationMinutes: number;
  status: ExamStatus;
  kind: ExamKind;
  purpose?: ExamPurpose;
  discussionEnabled?: boolean;
  scoringMode: ExamScoringMode;
  bandConversion?: IBandConversion;
  isPremium?: boolean;
  curriculum?: IExamCurriculum;
  topicTags?: string[];
  stats?: IExamStats;
  writingDiscipline?: IWritingDiscipline;
  sectionsCount: number;
  /** Distinct skills present in the sections, in IELTS order. */
  skills: SkillType[];
  createdAt: Date;
  type?: ExamKind;
  /** True when at least one student has attempted this exam (teacher view). */
  hasAttempts?: boolean;
  /** True when the exam is assigned to at least one class (teacher view). */
  hasAssignments?: boolean;
  /** Total attempts ever started on this exam (teacher view). */
  attemptsCount?: number;
  /** Attempts currently in progress (teacher view). */
  activeAttemptsCount?: number;
  contentRevision?: number;
}

export interface SerializedQuestionItem {
  id: string;
  questionNumber: number;
  prompt: string;
  promptDoc?: RichDocValue | null;
  acceptedAnswers: string[];
  points: number;
  explanation: string | null;
  explanationDoc?: RichDocValue | null;
  mediaIds: string[];
  media?: CandidateMediaItem[];
  speakingSupport?: SerializedSpeakingSupport;
}

export interface SerializedVocabularyItem extends IExamVocabularyItem {
  audioUrl?: string | null;
  imageUrl?: string | null;
}

export interface SerializedImageMatchingItem {
  _id?: Types.ObjectId | string;
  cardId?: Types.ObjectId | string;
  imageMediaId: Types.ObjectId | string;
  imageUrl?: string | null;
  acceptedAnswers: string[];
}

export interface SerializedLessonContent {
  preVocabulary?: {
    introDoc?: RichDocValue;
    introText?: string;
    introImageMediaId?: Types.ObjectId | string;
    introImageUrl?: string | null;
    cards: SerializedVocabularyItem[];
    warmupGroups?: ILessonContent["preVocabulary"] extends infer T
      ? T extends { warmupGroups?: infer W }
        ? W
        : never
      : never;
  };
  dictation?: ILessonContent["dictation"];
  postVocabulary?: {
    imageMatching?: {
      showWordBank: boolean;
      items: SerializedImageMatchingItem[];
    };
    miniReading?: NonNullable<ILessonContent["postVocabulary"]>["miniReading"];
    exerciseGroups?: NonNullable<ILessonContent["postVocabulary"]>["exerciseGroups"];
    summaryWriting?: NonNullable<ILessonContent["postVocabulary"]>["summaryWriting"];
  };
  writingSupport?: IWritingSupport;
}

export interface UpdateExamLessonResult {
  lessonContent: SerializedLessonContent | null;
  practiceFlow: IPracticeFlow | null;
  audioIntroBySection: Array<{ sectionId: string; seconds: number }>;
  steps: LessonStepKey[];
}

export interface SerializedPostSubmissionResources
  extends Omit<IExamPostSubmissionResources, "vocabularyItems"> {
  solutionDocumentMeta?: CandidateMediaItem | null;
  vocabularyItems?: SerializedVocabularyItem[];
}

export interface SerializedQuestionGroup {
  id: string;
  groupType: QuestionGroupType;
  instructions: string;
  instructionsDoc?: RichDocValue | null;
  config: Record<string, unknown>;
  /** Resolved group-level image (config.imageMediaId) with a presigned URL. */
  media: CandidateMediaItem[];
  questions: SerializedQuestionItem[];
}

export interface ExamSectionDetail {
  id: string;
  skill: SkillType;
  part: number;
  title: string;
  instructions: string | null;
  instructionsDoc?: RichDocValue | null;
  passageText: string | null;
  passageDoc?: RichDocValue | null;
  transcript: string | null;
  audioIntroEndSeconds?: number;
  mediaIds: string[];
  media: CandidateMediaItem[];
  questionGroups: SerializedQuestionGroup[];
}

export interface ExamDetail {
  difficulty?: ExamSummary["difficulty"];
  targetBandRange?: ExamSummary["targetBandRange"];
  id: string;
  title: string;
  description: string | null;
  bannerUrl?: string | null;
  durationMinutes: number;
  status: ExamStatus;
  kind: ExamKind;
  purpose?: ExamPurpose;
  discussionEnabled?: boolean;
  scoringMode: ExamScoringMode;
  bandConversion?: IBandConversion;
  disableTextSelection: boolean;
  listeningAudioMediaId?: string | null;
  listeningAudio?: CandidateMediaItem | null;
  isPremium?: boolean;
  bandConversionDefaults?: {
    listening: Array<{ minRaw: number; band: number }>;
    readingAcademic: Array<{ minRaw: number; band: number }>;
    readingGeneral: Array<{ minRaw: number; band: number }>;
  };
  curriculum?: IExamCurriculum;
  topicTags?: string[];
  stats?: IExamStats;
  writingDiscipline?: IWritingDiscipline;
  practiceFlow?: IPracticeFlow;
  lessonContent?: SerializedLessonContent;
  postSubmissionResources?: SerializedPostSubmissionResources;
  richMedia?: Record<string, string>;
  openAt: Date | null;
  closeAt: Date | null;
  /** True when at least one student has attempted this exam (teacher view). */
  hasAttempts?: boolean;
  /** True when the exam is assigned to at least one class (teacher view). */
  hasAssignments?: boolean;
  /** Total attempts ever started on this exam (teacher view). */
  attemptsCount?: number;
  /** Attempts currently in progress (teacher view). */
  activeAttemptsCount?: number;
  contentRevision: number;
  sections: ExamSectionDetail[];
  type?: ExamKind;
}

export interface StudentExamDetail extends CandidateExam {
  durationMinutes: number;
  status: ExamStatus;
  kind: ExamKind;
  purpose?: ExamPurpose;
  discussionEnabled?: boolean;
  scoringMode?: ExamScoringMode;
  bandConversion?: IBandConversion;
  curriculum?: IExamCurriculum;
  type?: ExamKind;
}

export type ExamListSort =
  | "date_desc"
  | "date_asc"
  | "title_asc"
  | "title_desc"
  | "collection_asc";

export interface ListExamsFilters {
  status?: ExamStatus;
  kind?: ExamKind;
  purpose?: ExamPurpose;
  type?: ExamKind;
  skill?: SkillType;
  collectionName?: string;
  hasCollection?: "true" | "false";
  search?: string;
  sort?: ExamListSort;
  page: number;
  limit: number;
}

export interface ExamFilter {
  status?: ExamStatus;
  kind?: ExamKind | { $in: Array<ExamKind | null> };
  purpose?: ExamPurpose | { $in: Array<ExamPurpose | null> } | { $ne: ExamPurpose };
  createdBy?: string;
  _id?: { $in: Types.ObjectId[] };
  "sections.skill"?: SkillType;
  $and?: Array<Record<string, unknown>>;
}

/** Mongo sort specs for the teacher practice list. */
export const EXAM_LIST_SORTS: Record<ExamListSort, Record<string, 1 | -1>> = {
  date_desc: { createdAt: -1 },
  date_asc: { createdAt: 1 },
  title_asc: { title: 1, createdAt: -1 },
  title_desc: { title: -1, createdAt: -1 },
  collection_asc: {
    "curriculum.collectionName": 1,
    "curriculum.testNumber": 1,
    "curriculum.part": 1,
    title: 1,
  },
};
