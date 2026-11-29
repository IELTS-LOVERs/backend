import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcrypt";
import mongoose, { type Types } from "mongoose";
import {
  validateBandConversion,
  resolveBandScore,
} from "../common/utils/band-conversion.js";
import {
  calculateOverallBand,
  calculateWritingBand,
} from "../common/utils/ielts-calculator.js";
import { connectDB, disconnectDB } from "../config/database.js";
import { ExamEventModel, type ExamEventType } from "../modules/anti-cheat/exam-event.model.js";
import { AssignmentModel } from "../modules/assignments/assignment.model.js";
import {
  buildResultDetails,
  collectExamQuestionBuckets,
  gradeGroupedQuestionsDetailed,
} from "../modules/attempts/attempt-grading.js";
import {
  AttemptModel,
  type IAttemptAnswer,
  type IAttemptScores,
} from "../modules/attempts/attempt.model.js";
import type { RawExamObject } from "../modules/attempts/attempt.types.js";
import { ClassModel } from "../modules/classes/class.model.js";
import { CollectionModel } from "../modules/collections/collection.model.js";
import { normalizeExamSectionNumbering } from "../modules/exams/exam-numbering.js";
import {
  ExamModel,
  type IBandConversion,
  type IBandThreshold,
  type IExam,
} from "../modules/exams/exam.model.js";
import { validateExamReadyForPublish } from "../modules/exams/exam.publish-validator.js";
import { WritingReviewModel } from "../modules/grading/writing-review.model.js";
import { MediaModel } from "../modules/media/media.model.js";
import {
  QuestionModel,
  type QuestionGroupType,
  type SkillType,
} from "../modules/questions/question.model.js";
import { UserModel } from "../modules/users/user.model.js";
import { SpeakingEvaluationModel } from "../modules/speaking/speaking-evaluation.model.js";
import { StudentWarningModel } from "../modules/warnings/warning.model.js";

const SALT_ROUNDS = 12;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export const DEMO_TEACHER_EMAIL = "teacher@ielts.com";
export const DEMO_ID_PREFIX = "67de";
export const DEMO_CLASS_CODE_REGEX = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/;

export interface SeedDemoCliFlags {
  cleanE2e: boolean;
  cleanOnly: boolean;
}

export function parseCliFlags(argv: readonly string[] = process.argv.slice(2)): SeedDemoCliFlags {
  const cleanOnly = argv.includes("--clean-only");
  const cleanE2e = cleanOnly || argv.includes("--clean-e2e");
  return { cleanE2e, cleanOnly };
}

/**
 * Deterministic 24-hex ObjectId generator scoped by namespace + integer index.
 * Guarantees zero duplicates and zero embedded subdoc ID drift across re-runs.
 */
export function demoId(namespace: string, index: number): Types.ObjectId {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error(`demoId index phải là số nguyên không âm, nhận được: ${index}`);
  }
  const nsHex = createHash("sha1").update(namespace).digest("hex").slice(0, 12);
  const idxHex = index.toString(16).padStart(8, "0");
  return new mongoose.Types.ObjectId(`${DEMO_ID_PREFIX}${nsHex}${idxHex}`);
}

export interface DemoStudentSpec {
  index: number;
  email: string;
  fullName: string;
  targetBand: number;
}

export const DEMO_STUDENTS: readonly DemoStudentSpec[] = [
  {
    index: 1,
    email: "demo.nguyen-minh-anh@ielts.vn",
    fullName: "Nguyễn Minh Anh",
    targetBand: 7.5,
  },
  {
    index: 2,
    email: "demo.tran-quoc-bao@ielts.vn",
    fullName: "Trần Quốc Bảo",
    targetBand: 7.0,
  },
  {
    index: 3,
    email: "demo.le-thao-vy@ielts.vn",
    fullName: "Lê Thảo Vy",
    targetBand: 8.0,
  },
  {
    index: 4,
    email: "demo.pham-gia-huy@ielts.vn",
    fullName: "Phạm Gia Huy",
    targetBand: 7.0,
  },
  {
    index: 5,
    email: "demo.hoang-khanh-linh@ielts.vn",
    fullName: "Hoàng Khánh Linh",
    targetBand: 7.5,
  },
  {
    index: 6,
    email: "demo.vu-duc-minh@ielts.vn",
    fullName: "Vũ Đức Minh",
    targetBand: 6.5,
  },
  {
    index: 7,
    email: "demo.dang-ngoc-ha@ielts.vn",
    fullName: "Đặng Ngọc Hà",
    targetBand: 6.5,
  },
  {
    index: 8,
    email: "demo.bui-tuan-kiet@ielts.vn",
    fullName: "Bùi Tuấn Kiệt",
    targetBand: 6.0,
  },
  {
    index: 9,
    email: "demo.do-phuong-nhi@ielts.vn",
    fullName: "Đỗ Phương Nhi",
    targetBand: 6.0,
  },
  {
    index: 10,
    email: "demo.ngo-quang-dung@ielts.vn",
    fullName: "Ngô Quang Dũng",
    targetBand: 6.5,
  },
];

export interface DemoClassSpec {
  index: number;
  name: string;
  code: string;
  description: string;
  studentIndexes: readonly number[];
  ageDays: number;
}

export const DEMO_CLASSES: readonly DemoClassSpec[] = [
  {
    index: 1,
    name: "IELTS Intensive 7.0 — K14",
    code: "K4M7NA",
    description: "Lớp luyện đề chuyên sâu mục tiêu Band 7.0+ khóa 14.",
    studentIndexes: [1, 2, 3, 4, 5, 6],
    ageDays: 16,
  },
  {
    index: 2,
    name: "IELTS Foundation 5.5 — K15",
    code: "K5F5NB",
    description: "Lớp nền tảng củng cố kỹ năng học thuật khóa 15.",
    studentIndexes: [7, 8, 9, 10],
    ageDays: 18,
  },
  {
    index: 3,
    name: "IELTS Writing & Reading — K16",
    code: "K6WR8C",
    description: "Lớp khai giảng mới chuyên đề Writing & Reading khóa 16.",
    studentIndexes: [],
    ageDays: 20,
  },
];

interface DemoQuestionSeed {
  prompt: string;
  acceptedAnswers: string[];
  wrongAnswer: string;
  explanation?: string;
}

interface DemoGroupSeed {
  bankIndex: number;
  skill: SkillType;
  part: number;
  groupType: QuestionGroupType;
  instructions: string;
  config: Record<string, unknown>;
  questions: DemoQuestionSeed[];
}

interface DemoSectionSeed {
  skill: SkillType;
  part: number;
  title: string;
  instructions: string;
  passageText?: string;
  transcript?: string;
  groups: DemoGroupSeed[];
}

export interface DemoExamSeed {
  index: number;
  title: string;
  description: string;
  collectionName: string;
  testNumber: number;
  orderIndex: number;
  durationMinutes: number;
  ageDays: number;
  bandConversion: IBandConversion;
  sections: DemoSectionSeed[];
}

const SIX_QUESTION_BAND_THRESHOLDS: IBandThreshold[] = [
  { minRaw: 0, band: 4.0 },
  { minRaw: 1, band: 4.5 },
  { minRaw: 2, band: 5.0 },
  { minRaw: 3, band: 6.0 },
  { minRaw: 4, band: 6.5 },
  { minRaw: 5, band: 7.5 },
  { minRaw: 6, band: 8.5 },
];

function buildSixQuestionBandConversion(): IBandConversion {
  return {
    mode: "custom",
    readingType: "academic",
    listeningThresholds: SIX_QUESTION_BAND_THRESHOLDS.map((t) => ({ ...t })),
    readingThresholds: SIX_QUESTION_BAND_THRESHOLDS.map((t) => ({ ...t })),
  };
}

export function buildDemoExamSeeds(): DemoExamSeed[] {
  return [
    {
      index: 1,
      title: "Cambridge IELTS 19 — Đề Thi Thử Số 01 (Academic)",
      description:
        "Đề thi thử IELTS Academic 3 kỹ năng Listening, Reading và Writing chuẩn khảo thí.",
      collectionName: "Cambridge IELTS 19",
      testNumber: 1,
      orderIndex: 1,
      durationMinutes: 150,
      ageDays: 15,
      bandConversion: buildSixQuestionBandConversion(),
      sections: [
        {
          skill: "listening",
          part: 1,
          title: "Listening Part 1 — Community Sports Centre",
          instructions: "Listen to the conversation and answer questions 1–4.",
          transcript:
            "Receptionist: Welcome to Oakwood Sports Centre. Membership starts at 45 pounds per month, and our swimming pool opens at 6:30 on weekdays. Ask for Clara at the front desk.",
          groups: [
            {
              bankIndex: 1,
              skill: "listening",
              part: 1,
              groupType: "form_completion",
              instructions:
                "Complete the registration notes below. Write ONE WORD AND/OR A NUMBER for each answer.",
              config: {
                maxWords: 2,
                allowNumbers: true,
                template: "Centre name: [1]\nMonthly fee (£): [2]\nCoordinator: [3]",
              },
              questions: [
                {
                  prompt: "Centre name: [1]",
                  acceptedAnswers: ["Oakwood", "oakwood"],
                  wrongAnswer: "riverside",
                  explanation: "The receptionist welcomes callers to Oakwood Sports Centre.",
                },
                {
                  prompt: "Monthly fee (£): [2]",
                  acceptedAnswers: ["45", "forty-five"],
                  wrongAnswer: "60",
                  explanation: "Membership starts at 45 pounds per month.",
                },
                {
                  prompt: "Coordinator: [3]",
                  acceptedAnswers: ["Clara", "clara"],
                  wrongAnswer: "sarah",
                  explanation: "Callers are advised to ask for Clara at the front desk.",
                },
              ],
            },
            {
              bankIndex: 2,
              skill: "listening",
              part: 1,
              groupType: "multiple_choice_single",
              instructions: "Choose the correct letter, A, B or C.",
              config: {
                options: [
                  { id: "A", text: "6:00 a.m." },
                  { id: "B", text: "6:30 a.m." },
                  { id: "C", text: "7:30 a.m." },
                ],
              },
              questions: [
                {
                  prompt: "What time does the swimming pool open on weekdays?",
                  acceptedAnswers: ["B"],
                  wrongAnswer: "A",
                  explanation: "The pool opens at 6:30 on weekdays.",
                },
              ],
            },
          ],
        },
        {
          skill: "listening",
          part: 2,
          title: "Listening Part 2 — Botanical Garden Tour",
          instructions: "Listen to the guide and answer questions 5–6.",
          transcript:
            "Guide: Today we begin in the Glasshouse Pavilion built in 1884, then walk north toward the medicinal herb terrace.",
          groups: [
            {
              bankIndex: 3,
              skill: "listening",
              part: 2,
              groupType: "multiple_choice_single",
              instructions: "Choose the correct letter, A, B or C.",
              config: {
                options: [
                  { id: "A", text: "1874" },
                  { id: "B", text: "1884" },
                  { id: "C", text: "1894" },
                ],
              },
              questions: [
                {
                  prompt: "When was the Glasshouse Pavilion built?",
                  acceptedAnswers: ["B"],
                  wrongAnswer: "C",
                  explanation: "The guide mentions it was built in 1884.",
                },
                {
                  prompt: "Which direction does the tour continue after the pavilion?",
                  acceptedAnswers: ["A"],
                  wrongAnswer: "C",
                  explanation:
                    "The guide explains that the tour continues north toward the medicinal herb terrace.",
                },
              ],
            },
          ],
        },
        {
          skill: "reading",
          part: 1,
          title: "Reading Passage 1 — Urban Microforests",
          instructions: "Read the passage and answer questions 1–4.",
          passageText:
            "Rapid urbanisation has prompted city planners to adopt compact Miyawaki microforests. Planted densely on plots as small as a tennis court, native saplings compete for sunlight and grow up to ten times faster than conventional parks. Studies in Utrecht and Yokohama recorded a four-degree drop in summer surface temperature within three years, although maintenance during the first two winters remains essential for root stability.",
          groups: [
            {
              bankIndex: 4,
              skill: "reading",
              part: 1,
              groupType: "true_false_not_given",
              instructions:
                "Do the following statements agree with the information given in Reading Passage 1?",
              config: {
                options: [
                  { id: "TRUE", text: "TRUE" },
                  { id: "FALSE", text: "FALSE" },
                  { id: "NOT GIVEN", text: "NOT GIVEN" },
                ],
              },
              questions: [
                {
                  prompt:
                    "Microforests can be established on land areas no larger than a tennis court.",
                  acceptedAnswers: ["TRUE"],
                  wrongAnswer: "FALSE",
                  explanation: "Paragraph 1 notes plots as small as a tennis court.",
                },
                {
                  prompt: "Microforests require zero care immediately after planting.",
                  acceptedAnswers: ["FALSE"],
                  wrongAnswer: "TRUE",
                  explanation: "Maintenance during the first two winters remains essential.",
                },
                {
                  prompt:
                    "Yokohama spent more funding on microforests than Utrecht did.",
                  acceptedAnswers: ["NOT GIVEN"],
                  wrongAnswer: "TRUE",
                  explanation: "No budget comparison between the two cities is given.",
                },
              ],
            },
            {
              bankIndex: 5,
              skill: "reading",
              part: 1,
              groupType: "summary_completion",
              instructions:
                "Complete the summary below. Choose ONE WORD ONLY from the passage for each answer.",
              config: {
                maxWords: 1,
                allowNumbers: false,
                template: "Dense planting forces young trees to compete for [4].",
              },
              questions: [
                {
                  prompt: "Dense planting forces young trees to compete for [4].",
                  acceptedAnswers: ["sunlight"],
                  wrongAnswer: "water",
                  explanation: "Native saplings compete for sunlight.",
                },
              ],
            },
          ],
        },
        {
          skill: "reading",
          part: 2,
          title: "Reading Passage 2 — Thermal Storage Architecture",
          instructions: "Read the passage and answer questions 5–6.",
          passageText:
            "Paragraph A: Historic courtyard homes in arid regions relied on thick adobe walls to absorb daytime heat and release warmth after sunset. Paragraph B: Modern phase-change panels replicate this thermal lag using bio-based wax inside lightweight wallboards, cutting peak cooling loads by nearly a third.",
          groups: [
            {
              bankIndex: 6,
              skill: "reading",
              part: 2,
              groupType: "matching_headings",
              instructions:
                "Choose the correct heading for each paragraph from the list of headings below.",
              config: {
                headingsPool: [
                  { id: "i", text: "Passive cooling in traditional dwellings" },
                  { id: "ii", text: "Engineered materials for peak demand reduction" },
                  { id: "iii", text: "Drawbacks of rooftop solar arrays" },
                ],
                allowReuse: false,
              },
              questions: [
                {
                  prompt: "Paragraph A",
                  acceptedAnswers: ["i"],
                  wrongAnswer: "iii",
                  explanation: "Paragraph A describes passive thermal storage in adobe homes.",
                },
                {
                  prompt: "Paragraph B",
                  acceptedAnswers: ["ii"],
                  wrongAnswer: "i",
                  explanation: "Paragraph B explains engineered phase-change wallboards.",
                },
              ],
            },
          ],
        },
        {
          skill: "writing",
          part: 1,
          title: "Academic Writing (Task 1 & Task 2)",
          instructions: "Complete both Writing Task 1 and Writing Task 2.",
          groups: [
            {
              bankIndex: 7,
              skill: "writing",
              part: 1,
              groupType: "writing_task_1",
              instructions:
                "You should spend about 20 minutes on this task. Write at least 150 words.",
              config: { minWords: 150 },
              questions: [
                {
                  prompt:
                    "The line graph below compares the percentage of households using renewable electricity across three European countries from 2010 to 2024. Summarise the information by selecting and reporting the main features, and make comparisons where relevant.",
                  acceptedAnswers: [],
                  wrongAnswer: "",
                },
              ],
            },
            {
              bankIndex: 8,
              skill: "writing",
              part: 1,
              groupType: "writing_task_2",
              instructions:
                "You should spend about 40 minutes on this task. Write at least 250 words.",
              config: { minWords: 250 },
              questions: [
                {
                  prompt:
                    "Some urban planners argue that private cars should be banned from city centres to reduce emissions, while others believe improved public transport alone is sufficient. Discuss both views and give your own opinion.",
                  acceptedAnswers: [],
                  wrongAnswer: "",
                },
              ],
            },
          ],
        },
      ],
    },
    {
      index: 2,
      title: "IELTS Academic Mock — Đề Chuyên Sâu Số 02 (Environment & Tech)",
      description:
        "Đề luyện thi tập trung chủ đề Môi trường và Công nghệ số với đầy đủ 3 kỹ năng.",
      collectionName: "Bộ Đề Chuyên Sâu 2026",
      testNumber: 2,
      orderIndex: 2,
      durationMinutes: 150,
      ageDays: 17,
      bandConversion: buildSixQuestionBandConversion(),
      sections: [
        {
          skill: "listening",
          part: 1,
          title: "Listening Part 1 — Green Campus Initiative",
          instructions: "Listen to the briefing and answer questions 1–3.",
          transcript:
            "Coordinator: Our campus recycling hub is located behind the Library, collects e-waste every Friday, and has already diverted 18 tonnes of plastic.",
          groups: [
            {
              bankIndex: 9,
              skill: "listening",
              part: 1,
              groupType: "note_completion",
              instructions:
                "Complete the notes below. Write ONE WORD AND/OR A NUMBER for each answer.",
              config: {
                maxWords: 1,
                allowNumbers: true,
                template:
                  "Hub location: behind the [1]\nE-waste collection day: [2]\nPlastic diverted (tonnes): [3]",
              },
              questions: [
                {
                  prompt: "Hub location: behind the [1]",
                  acceptedAnswers: ["library", "Library"],
                  wrongAnswer: "cafeteria",
                  explanation: "The hub is behind the Library.",
                },
                {
                  prompt: "E-waste collection day: [2]",
                  acceptedAnswers: ["Friday", "friday"],
                  wrongAnswer: "Monday",
                  explanation: "E-waste is collected every Friday.",
                },
                {
                  prompt: "Plastic diverted (tonnes): [3]",
                  acceptedAnswers: ["18", "eighteen"],
                  wrongAnswer: "12",
                  explanation: "18 tonnes of plastic have been diverted.",
                },
              ],
            },
          ],
        },
        {
          skill: "listening",
          part: 2,
          title: "Listening Part 2 — Sensor Networks in Agriculture",
          instructions: "Listen to the lecture excerpt and answer questions 4–6.",
          transcript:
            "Lecturer: Soil moisture sensors reduce irrigation waste by 28 percent, transmit readings via low-power radio, and require battery replacement only every four years.",
          groups: [
            {
              bankIndex: 10,
              skill: "listening",
              part: 2,
              groupType: "multiple_choice_single",
              instructions: "Choose the correct letter, A, B or C.",
              config: {
                options: [
                  { id: "A", text: "18%" },
                  { id: "B", text: "28%" },
                  { id: "C", text: "38%" },
                ],
              },
              questions: [
                {
                  prompt: "By how much do soil moisture sensors cut irrigation waste?",
                  acceptedAnswers: ["B"],
                  wrongAnswer: "A",
                  explanation: "The lecturer cites a 28 percent reduction.",
                },
                {
                  prompt: "How do the field sensors transmit readings?",
                  acceptedAnswers: ["A"],
                  wrongAnswer: "C",
                  explanation: "Readings are sent via low-power radio.",
                },
                {
                  prompt: "How often must sensor batteries be replaced?",
                  acceptedAnswers: ["C"],
                  wrongAnswer: "A",
                  explanation: "Batteries last four years before replacement.",
                },
              ],
            },
          ],
        },
        {
          skill: "reading",
          part: 1,
          title: "Reading Passage 1 — Algorithmic Weather Forecasting",
          instructions: "Read the passage and answer questions 1–3.",
          passageText:
            "Graph-based neural weather models now produce ten-day global forecasts in under two minutes on a single accelerator, whereas physics-based supercomputers require hours. Meteorologists emphasize that these data-driven systems still rely on historical atmospheric reanalyses compiled by traditional agencies and struggle to predict unprecedented micro-scale storms.",
          groups: [
            {
              bankIndex: 11,
              skill: "reading",
              part: 1,
              groupType: "yes_no_not_given",
              instructions:
                "Do the following statements agree with the claims of the writer in Reading Passage 1?",
              config: {
                options: [
                  { id: "YES", text: "YES" },
                  { id: "NO", text: "NO" },
                  { id: "NOT GIVEN", text: "NOT GIVEN" },
                ],
              },
              questions: [
                {
                  prompt:
                    "Neural weather models generate ten-day forecasts faster than physics-based supercomputers.",
                  acceptedAnswers: ["YES"],
                  wrongAnswer: "NO",
                  explanation: "Under two minutes versus hours.",
                },
                {
                  prompt:
                    "Data-driven models operate without any historical weather datasets.",
                  acceptedAnswers: ["NO"],
                  wrongAnswer: "YES",
                  explanation: "They still rely on historical atmospheric reanalyses.",
                },
                {
                  prompt:
                    "Most national weather agencies have retired their supercomputers.",
                  acceptedAnswers: ["NOT GIVEN"],
                  wrongAnswer: "YES",
                  explanation: "No retirement figures are stated.",
                },
              ],
            },
          ],
        },
        {
          skill: "reading",
          part: 2,
          title: "Reading Passage 2 — Deep-Sea Mineral Governance",
          instructions: "Read the passage and answer questions 4–6.",
          passageText:
            "Polymetallic nodules on the abyssal plain form over millions of years around shell fragments. Marine biologists warn that sediment plumes generated by seabed collectors could smother filter-feeding sponges hundreds of metres away, prompting calls for a decade-long moratorium until baseline biodiversity surveys conclude.",
          groups: [
            {
              bankIndex: 12,
              skill: "reading",
              part: 2,
              groupType: "sentence_completion",
              instructions:
                "Complete the sentences below. Choose ONE WORD ONLY from the passage for each answer.",
              config: {
                maxWords: 1,
                allowNumbers: false,
                template:
                  "Nodules slowly accumulate around [4] fragments.\nSuspended [5] plumes threaten distant sponges.\nResearchers advocate a ten-year [6] pending further surveys.",
              },
              questions: [
                {
                  prompt: "Nodules slowly accumulate around [4] fragments.",
                  acceptedAnswers: ["shell"],
                  wrongAnswer: "rock",
                  explanation: "Nodules form around shell fragments.",
                },
                {
                  prompt: "Suspended [5] plumes threaten distant sponges.",
                  acceptedAnswers: ["sediment"],
                  wrongAnswer: "mineral",
                  explanation: "Sediment plumes could smother sponges.",
                },
                {
                  prompt: "Researchers advocate a ten-year [6] pending further surveys.",
                  acceptedAnswers: ["moratorium"],
                  wrongAnswer: "subsidy",
                  explanation: "There are calls for a decade-long moratorium.",
                },
              ],
            },
          ],
        },
        {
          skill: "writing",
          part: 1,
          title: "Academic Writing (Task 1 & Task 2)",
          instructions: "Complete both Writing Task 1 and Writing Task 2.",
          groups: [
            {
              bankIndex: 13,
              skill: "writing",
              part: 1,
              groupType: "writing_task_1",
              instructions:
                "You should spend about 20 minutes on this task. Write at least 150 words.",
              config: { minWords: 150 },
              questions: [
                {
                  prompt:
                    "The diagram illustrates the stages involved in recycling waste glass bottles into new commercial containers. Summarise the main stages and highlight key transformations.",
                  acceptedAnswers: [],
                  wrongAnswer: "",
                },
              ],
            },
            {
              bankIndex: 14,
              skill: "writing",
              part: 1,
              groupType: "writing_task_2",
              instructions:
                "You should spend about 40 minutes on this task. Write at least 250 words.",
              config: { minWords: 250 },
              questions: [
                {
                  prompt:
                    "Artificial intelligence tools are increasingly used in university coursework. Do the advantages of adopting AI in higher education outweigh the disadvantages?",
                  acceptedAnswers: [],
                  wrongAnswer: "",
                },
              ],
            },
          ],
        },
      ],
    },
    {
      index: 3,
      title: "IELTS Academic Mock — Đề Chuẩn Đầu Ra Số 03 (Urban & Culture)",
      description:
        "Đề đánh giá chuẩn đầu ra chủ đề Đô thị hóa và Di sản văn hóa cho lớp Intensive.",
      collectionName: "Bộ Đề Chuẩn Đầu Ra 2026",
      testNumber: 3,
      orderIndex: 3,
      durationMinutes: 150,
      ageDays: 19,
      bandConversion: buildSixQuestionBandConversion(),
      sections: [
        {
          skill: "listening",
          part: 1,
          title: "Listening Part 1 — Heritage Museum Volunteering",
          instructions: "Listen to the coordinator and answer questions 1–3.",
          transcript:
            "Staff: Weekend volunteers check in at the East Gate, receive a linen badge, and help visitors in the Textile Gallery.",
          groups: [
            {
              bankIndex: 15,
              skill: "listening",
              part: 1,
              groupType: "form_completion",
              instructions:
                "Complete the volunteer sheet below. Write ONE WORD ONLY for each answer.",
              config: {
                maxWords: 1,
                allowNumbers: false,
                template:
                  "Check-in entrance: [1] Gate\nProvided item: linen [2]\nAssigned room: [3] Gallery",
              },
              questions: [
                {
                  prompt: "Check-in entrance: [1] Gate",
                  acceptedAnswers: ["East", "east"],
                  wrongAnswer: "West",
                  explanation: "Volunteers check in at the East Gate.",
                },
                {
                  prompt: "Provided item: linen [2]",
                  acceptedAnswers: ["badge"],
                  wrongAnswer: "jacket",
                  explanation: "They receive a linen badge.",
                },
                {
                  prompt: "Assigned room: [3] Gallery",
                  acceptedAnswers: ["Textile", "textile"],
                  wrongAnswer: "Sculpture",
                  explanation: "Assigned to the Textile Gallery.",
                },
              ],
            },
          ],
        },
        {
          skill: "listening",
          part: 2,
          title: "Listening Part 2 — Transit Signal Priority",
          instructions: "Listen to the engineer and answer questions 4–6.",
          transcript:
            "Engineer: Tram signal priority cut peak delays by 22 percent on Route 7, without reducing pedestrian crossing times.",
          groups: [
            {
              bankIndex: 16,
              skill: "listening",
              part: 2,
              groupType: "multiple_choice_single",
              instructions: "Choose the correct letter, A, B or C.",
              config: {
                options: [
                  { id: "A", text: "12%" },
                  { id: "B", text: "22%" },
                  { id: "C", text: "32%" },
                ],
              },
              questions: [
                {
                  prompt: "What was the delay reduction on Route 7?",
                  acceptedAnswers: ["B"],
                  wrongAnswer: "A",
                  explanation: "Delays fell by 22 percent.",
                },
                {
                  prompt: "Which group saw no reduction in crossing time?",
                  acceptedAnswers: ["A"],
                  wrongAnswer: "B",
                  explanation: "Pedestrian crossing times stayed unchanged.",
                },
                {
                  prompt: "Which transit vehicle was tested first?",
                  acceptedAnswers: ["C"],
                  wrongAnswer: "A",
                  explanation: "Trams were equipped with signal priority.",
                },
              ],
            },
          ],
        },
        {
          skill: "reading",
          part: 1,
          title: "Reading Passage 1 — Night Markets & Civic Identity",
          instructions: "Read the passage and answer questions 1–3.",
          passageText:
            "Once dismissed as informal street trade, curated night markets in Taipei and Bangkok now anchor municipal tourism strategies. Municipal audits indicate that micro-vendors earn nearly forty percent of their monthly revenue after 7 p.m., though noise ordinances increasingly require acoustic barriers near residential blocks.",
          groups: [
            {
              bankIndex: 17,
              skill: "reading",
              part: 1,
              groupType: "true_false_not_given",
              instructions:
                "Do the following statements agree with the information given in Reading Passage 1?",
              config: {
                options: [
                  { id: "TRUE", text: "TRUE" },
                  { id: "FALSE", text: "FALSE" },
                  { id: "NOT GIVEN", text: "NOT GIVEN" },
                ],
              },
              questions: [
                {
                  prompt: "City governments now include night markets in tourism plans.",
                  acceptedAnswers: ["TRUE"],
                  wrongAnswer: "FALSE",
                  explanation: "Curated night markets anchor municipal tourism strategies.",
                },
                {
                  prompt:
                    "Micro-vendors generate less than ten percent of monthly income in the evening.",
                  acceptedAnswers: ["FALSE"],
                  wrongAnswer: "TRUE",
                  explanation: "They earn nearly forty percent after 7 p.m.",
                },
                {
                  prompt: "Taipei operates more night markets than Bangkok.",
                  acceptedAnswers: ["NOT GIVEN"],
                  wrongAnswer: "TRUE",
                  explanation: "No count comparison is provided.",
                },
              ],
            },
          ],
        },
        {
          skill: "reading",
          part: 2,
          title: "Reading Passage 2 — Acoustic Timber Concert Halls",
          instructions: "Read the passage and answer questions 4–6.",
          passageText:
            "Engineered spruce panels milled in curved ribs diffuse mid-frequency notes evenly across balconies. Unlike porous foam that absorbs energy prematurely, varnished timber preserves reverberation times near two seconds, an interval prized by symphonic conductors.",
          groups: [
            {
              bankIndex: 18,
              skill: "reading",
              part: 2,
              groupType: "short_answer",
              instructions:
                "Answer the questions below. Choose NO MORE THAN TWO WORDS from the passage for each answer.",
              config: { maxWords: 2, allowNumbers: false },
              questions: [
                {
                  prompt: "Which type of wood is shaped into curved ribs?",
                  acceptedAnswers: ["spruce", "engineered spruce"],
                  wrongAnswer: "oak",
                  explanation: "Engineered spruce panels are milled into curved ribs.",
                },
                {
                  prompt: "What material absorbs sound energy too early?",
                  acceptedAnswers: ["porous foam", "foam"],
                  wrongAnswer: "concrete",
                  explanation: "Unlike porous foam that absorbs energy prematurely.",
                },
                {
                  prompt: "How long is the ideal reverberation interval mentioned?",
                  acceptedAnswers: ["two seconds"],
                  wrongAnswer: "five seconds",
                  explanation: "Varnished timber preserves reverberation times near two seconds.",
                },
              ],
            },
          ],
        },
        {
          skill: "writing",
          part: 1,
          title: "Academic Writing (Task 1 & Task 2)",
          instructions: "Complete both Writing Task 1 and Writing Task 2.",
          groups: [
            {
              bankIndex: 19,
              skill: "writing",
              part: 1,
              groupType: "writing_task_1",
              instructions:
                "You should spend about 20 minutes on this task. Write at least 150 words.",
              config: { minWords: 150 },
              questions: [
                {
                  prompt:
                    "The bar chart compares weekly hours spent on cultural activities by three age groups in 2015 and 2025. Summarise the main trends and make comparisons.",
                  acceptedAnswers: [],
                  wrongAnswer: "",
                },
              ],
            },
            {
              bankIndex: 20,
              skill: "writing",
              part: 1,
              groupType: "writing_task_2",
              instructions:
                "You should spend about 40 minutes on this task. Write at least 250 words.",
              config: { minWords: 250 },
              questions: [
                {
                  prompt:
                    "Governments should invest more in preserving historic buildings than in constructing modern housing blocks. To what extent do you agree or disagree?",
                  acceptedAnswers: [],
                  wrongAnswer: "",
                },
              ],
            },
          ],
        },
      ],
    },
  ];
}

// Fix Exam 1 question 6 options clarity: keep distinct option sets per question group
function fixExamSectionQuestionConfigs(exams: DemoExamSeed[]): DemoExamSeed[] {
  // Exam 1 Listening Part 2 has 2 questions in one MC group; split into clean distinct prompts/options
  const exam1 = exams[0];
  if (exam1) {
    const l2 = exam1.sections[1];
    if (l2 && l2.groups[0] && l2.groups[0].questions.length === 2) {
      const q2 = l2.groups[0].questions[1];
      l2.groups[0].questions = [l2.groups[0].questions[0]];
      l2.groups.push({
        bankIndex: 21,
        skill: "listening",
        part: 2,
        groupType: "multiple_choice_single",
        instructions: "Choose the correct letter, A, B or C.",
        config: {
          options: [
            { id: "A", text: "North toward the herb terrace" },
            { id: "B", text: "South toward the rose archway" },
            { id: "C", text: "East toward the lake jetty" },
          ],
        },
        questions: [q2],
      });
    }
  }
  const exam2 = exams[1];
  if (exam2) {
    const l2 = exam2.sections[1];
    if (l2 && l2.groups[0] && l2.groups[0].questions.length === 3) {
      const [q1, q2, q3] = l2.groups[0].questions;
      l2.groups[0].questions = [q1];
      l2.groups.push(
        {
          bankIndex: 22,
          skill: "listening",
          part: 2,
          groupType: "multiple_choice_single",
          instructions: "Choose the correct letter, A, B or C.",
          config: {
            options: [
              { id: "A", text: "Low-power radio" },
              { id: "B", text: "Satellite uplink" },
              { id: "C", text: "Fibre-optic cable" },
            ],
          },
          questions: [q2],
        },
        {
          bankIndex: 23,
          skill: "listening",
          part: 2,
          groupType: "multiple_choice_single",
          instructions: "Choose the correct letter, A, B or C.",
          config: {
            options: [
              { id: "A", text: "Every year" },
              { id: "B", text: "Every two years" },
              { id: "C", text: "Every four years" },
            ],
          },
          questions: [q3],
        }
      );
    }
  }
  const exam3 = exams[2];
  if (exam3) {
    const l2 = exam3.sections[1];
    if (l2 && l2.groups[0] && l2.groups[0].questions.length === 3) {
      const [q1, q2, q3] = l2.groups[0].questions;
      l2.groups[0].questions = [q1];
      l2.groups.push(
        {
          bankIndex: 24,
          skill: "listening",
          part: 2,
          groupType: "multiple_choice_single",
          instructions: "Choose the correct letter, A, B or C.",
          config: {
            options: [
              { id: "A", text: "Pedestrians" },
              { id: "B", text: "Delivery vans" },
              { id: "C", text: "Cyclists" },
            ],
          },
          questions: [q2],
        },
        {
          bankIndex: 25,
          skill: "listening",
          part: 2,
          groupType: "multiple_choice_single",
          instructions: "Choose the correct letter, A, B or C.",
          config: {
            options: [
              { id: "A", text: "Shuttle buses" },
              { id: "B", text: "Taxis" },
              { id: "C", text: "Trams" },
            ],
          },
          questions: [q3],
        }
      );
    }
  }
  return exams;
}

export interface BuiltExamDocumentInput {
  seedIndex: number;
  _id: Types.ObjectId;
  title: string;
  description: string;
  kind: "mock";
  scoringMode: "band";
  bandConversion: IBandConversion;
  curriculum: {
    collectionName: string;
    testNumber: number;
    orderIndex: number;
  };
  durationMinutes: number;
  sections: Array<{
    _id: Types.ObjectId;
    skill: SkillType;
    part: number;
    title: string;
    instructions: string;
    passageText?: string;
    transcript?: string;
    questionGroups: Array<{
      _id: Types.ObjectId;
      groupType: QuestionGroupType;
      instructions: string;
      config: Record<string, unknown>;
      questions: Array<{
        _id: Types.ObjectId;
        questionNumber: number;
        prompt: string;
        acceptedAnswers: string[];
        points: number;
        explanation?: string;
      }>;
    }>;
  }>;
  status: "published";
  contentRevision: number;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
  wrongAnswersByQuestionId: Map<string, string>;
}

export function buildDemoExamDocuments(
  teacherId: Types.ObjectId,
  anchorMs: number
): BuiltExamDocumentInput[] {
  const seeds = fixExamSectionQuestionConfigs(buildDemoExamSeeds());
  let sectionSeq = 0;
  let groupSeq = 0;
  let questionSeq = 0;

  return seeds.map((seed) => {
    const wrongAnswersByQuestionId = new Map<string, string>();
    const rawSections = seed.sections.map((sec) => {
      sectionSeq += 1;
      const sectionId = demoId("exam-section", sectionSeq);
      const questionGroups = sec.groups.map((grp) => {
        groupSeq += 1;
        const groupId = demoId("exam-group", groupSeq);
        const questions = grp.questions.map((q, qIdx) => {
          questionSeq += 1;
          const qId = demoId("exam-question", questionSeq);
          wrongAnswersByQuestionId.set(qId.toString(), q.wrongAnswer);
          return {
            _id: qId,
            questionNumber: qIdx + 1,
            prompt: q.prompt,
            acceptedAnswers: [...q.acceptedAnswers],
            points: 1,
            ...(q.explanation ? { explanation: q.explanation } : {}),
          };
        });
        return {
          _id: groupId,
          groupType: grp.groupType,
          instructions: grp.instructions,
          config: { ...grp.config },
          questions,
        };
      });

      return {
        _id: sectionId,
        skill: sec.skill,
        part: sec.part,
        title: sec.title,
        instructions: sec.instructions,
        ...(sec.passageText ? { passageText: sec.passageText } : {}),
        ...(sec.transcript ? { transcript: sec.transcript } : {}),
        questionGroups,
      };
    });

    const normalized = normalizeExamSectionNumbering(rawSections);
    const createdAt = new Date(anchorMs - seed.ageDays * DAY_MS);

    const examDoc: BuiltExamDocumentInput = {
      seedIndex: seed.index,
      _id: demoId("exam", seed.index),
      title: seed.title,
      description: seed.description,
      kind: "mock",
      scoringMode: "band",
      bandConversion: seed.bandConversion,
      curriculum: {
        collectionName: seed.collectionName,
        testNumber: seed.testNumber,
        orderIndex: seed.orderIndex,
      },
      durationMinutes: seed.durationMinutes,
      sections: normalized.sections,
      status: "published",
      contentRevision: 1,
      createdBy: teacherId,
      createdAt,
      updatedAt: createdAt,
      wrongAnswersByQuestionId,
    };

    // Validate publish-readiness and custom band conversion upfront
    const bandIssues = validateBandConversion(examDoc.bandConversion);
    if (bandIssues.length > 0) {
      throw new Error(`Band conversion invalid for ${examDoc.title}: ${bandIssues.join("; ")}`);
    }
    validateExamReadyForPublish(examDoc as unknown as IExam);

    return examDoc;
  });
}

export interface DemoAttemptSpec {
  index: number;
  studentIndex: number;
  examIndex: number;
  assignmentIndex: number;
  submittedOffsetMs: number;
  listeningRaw: number;
  readingRaw: number;
  rotationSeed: number;
  suspicious?: boolean;
  events?: ExamEventType[];
  grading?: {
    task1Score: number;
    task2Score: number;
    task1Comment: string;
    task2Comment: string;
    generalFeedback: string;
  };
  writingEssays: {
    task1: string;
    task2: string;
  };
}

const ESSAY_SETS = {
  strong: {
    task1:
      "The chart illustrates notable shifts in renewable electricity adoption among households across three European nations between 2010 and 2024. Overall, all three countries recorded substantial upward trajectories over the fourteen-year span, with the Nordic leader maintaining the highest proportion throughout the entire period.\n\nIn 2010, household uptake stood at 42% in the leading country, compared with 24% and 15% in the remaining two markets. Between 2010 and 2016, growth remained gradual across all three regions, rising by roughly eight to ten percentage points in each market as early grid upgrades took effect. Following steady policy incentives and declining solar panel costs, adoption accelerated sharply after 2016, reaching 84% in the top nation and surpassing 62% in the second country by 2024. Meanwhile, the third nation tripled its initial share to finish at 48%, narrowing the relative gap slightly during the final four years of the survey.",
    task2:
      "Urban transport policy remains central to decarbonising major metropolitan areas. While some planners advocate prohibiting private cars inside city centres altogether, others contend that expanding reliable public transit is sufficient to shift commuter habits. In my view, comprehensive transit investment should come first, paired with targeted vehicle restrictions.\n\nProponents of outright bans argue that removing private vehicles immediately reduces nitrogen oxide levels and frees valuable street space for express buses and protected cycling lanes. Cities that introduced pedestrianised cores have reported cleaner air, quieter residential streets, and higher retail footfall around central squares. Nevertheless, sudden blanket bans without viable alternatives risk isolating shift workers, elderly citizens, and residents with mobility needs who live outside existing rail corridors.\n\nConversely, upgrading metro frequency, building suburban park-and-ride hubs, and expanding electric tram networks address congestion at its source by making public transport noticeably faster and cheaper than driving. Integrated contactless ticketing further removes friction for daily commuters switching between modes. Once dependable coverage is established across outer districts, congestion pricing or low-emission zones can deter unnecessary car journeys without penalising vulnerable travellers. Moreover, revenue from such charges can be reinvested directly into green bus fleets and safer pavements. Therefore, combining high-capacity public transit with selective access limits offers the most practical and equitable path toward sustainable cities.",
  },
  mid: {
    task1:
      "The given chart compares how many households used renewable power in three European countries from 2010 to 2024. Overall, the percentages increased noticeably in every country over the 14-year period, and Country A stayed in first place from start to finish.\n\nAt the beginning of the period, Country A had the largest figure at around 42%, while Country B and Country C were noticeably lower at 24% and 15%, respectively. Over the next six years, all three figures rose steadily by around seven to nine percentage points. After 2016, growth became significantly faster in every market. By 2024, Country A reached over 84%, which was double its starting rate, while Country B climbed to roughly 62%. Although Country C had the lowest figures throughout, it increased more than threefold to finish at almost 48% by the end of the timeframe.",
    task2:
      "Many people debate whether private cars should be banned from city centres or if better public transport is enough to solve traffic and pollution problems. Both approaches have strong points, although I think improving public transport is much more practical before introducing strict bans.\n\nOn the one hand, banning private cars directly reduces air pollution and traffic jams in crowded urban streets. Fewer cars also create safer spaces for pedestrians and cyclists, making historic centres more pleasant to visit. In addition, delivery trucks and emergency vehicles can move faster when roads are less congested. However, if buses and trains are crowded, slow, or unreliable, commuters may face serious inconvenience when travelling to work or school.\n\nOn the other hand, investing in fast buses, clean metro lines, and affordable tickets encourages citizens to leave their cars at home voluntarily. When public transport runs on time and connects suburban areas with downtown offices, many drivers naturally switch to trains to save money on fuel and parking. After that, city councils can introduce small congestion fees during peak hours to discourage unnecessary driving. In conclusion, governments should prioritise building modern public transport while gradually limiting private vehicles in central districts.",
  },
  foundation: {
    task1:
      "The chart shows the percentage of households using renewable electricity in three countries between 2010 and 2024. Overall, the trend went up in all three countries during this time, and the first country always had the highest number.\n\nIn 2010, the first country was the highest with 42 percent. At the same time, the second country was 24 percent and the third country was only 15 percent. From 2010 to 2016, the figures increased slowly in every country. After 2016, the growth rate became faster for all three nations. By 2020, the first country reached about 68 percent, while the second reached 48 percent and the third reached 32 percent. In the final year of 2024, the first country reached 84 percent, which was nearly double its starting level, while the other two countries reached 62 percent and 48 percent respectively.",
    task2:
      "Nowadays, traffic pollution in big cities is a serious issue that affects daily life and public health. Some people think private cars should not be allowed in the city centre, while others believe better buses and trains are enough. I believe improving public transport is a good first step before making strict rules.\n\nOn the one hand, if private cars are banned from central roads, air quality will become cleaner and streets will be much quieter. People can walk and cycle more safely, and shops may attract more visitors. However, some families still need cars for work, carrying heavy goods, or emergency travel, especially when they live far from train stations.\n\nOn the other hand, if public transport is fast, cheap, and comfortable, many workers will choose buses or the metro instead of driving every day. Cities should also add more bus stops and run trains more frequently during rush hour so passengers do not have to wait too long. When public transport is convenient enough, traffic jams will drop naturally. In conclusion, better public transport helps reduce traffic and pollution without causing serious trouble for local residents.",
  },
};

export const DEMO_ATTEMPT_SPECS: readonly DemoAttemptSpec[] = [
  // Older history (-14d to -3d)
  {
    index: 1,
    studentIndex: 1, // Nguyễn Minh Anh (K14) -> 7.0
    examIndex: 3,
    assignmentIndex: 3,
    submittedOffsetMs: 14 * DAY_MS,
    listeningRaw: 5,
    readingRaw: 5,
    rotationSeed: 1,
    grading: {
      task1Score: 6.5,
      task2Score: 6.5,
      task1Comment: "Bố cục rõ ràng, số liệu so sánh chính xác.",
      task2Comment: "Lập luận mạch lạc, cần đa dạng thêm collocations học thuật.",
      generalFeedback: "Bài làm tốt ở mức Band 6.5 Writing, tiếp tục giữ tốc độ làm bài.",
    },
    writingEssays: ESSAY_SETS.mid,
  },
  {
    index: 2,
    studentIndex: 7, // Đặng Ngọc Hà (K15) -> 5.5
    examIndex: 2,
    assignmentIndex: 5,
    submittedOffsetMs: 13 * DAY_MS,
    listeningRaw: 3,
    readingRaw: 2,
    rotationSeed: 2,
    grading: {
      task1Score: 5.5,
      task2Score: 5.5,
      task1Comment: "Có overview nhưng thiếu điểm nhấn xu hướng giữa kỳ.",
      task2Comment: "Ý tưởng đúng trọng tâm, lưu ý lỗi chia thì và mạo từ.",
      generalFeedback: "Cần ôn thêm cấu trúc câu phức và từ vựng chủ đề môi trường.",
    },
    writingEssays: ESSAY_SETS.foundation,
  },
  {
    index: 3,
    studentIndex: 2, // Trần Quốc Bảo (K14) -> 6.5
    examIndex: 2,
    assignmentIndex: 2,
    submittedOffsetMs: 12 * DAY_MS,
    listeningRaw: 4,
    readingRaw: 4,
    rotationSeed: 3,
    grading: {
      task1Score: 6.0,
      task2Score: 6.0,
      task1Comment: "Mô tả đúng quy trình tái chế, chuyển ý ổn.",
      task2Comment: "Quan điểm rõ, ví dụ hỗ trợ cần cụ thể hơn.",
      generalFeedback: "Đạt Band 6.0 Writing, cần mở rộng phân tích hệ quả.",
    },
    writingEssays: ESSAY_SETS.mid,
  },
  {
    index: 4,
    studentIndex: 3, // Lê Thảo Vy (K14) -> 8.0
    examIndex: 3,
    assignmentIndex: 3,
    submittedOffsetMs: 11 * DAY_MS,
    listeningRaw: 6,
    readingRaw: 5,
    rotationSeed: 4,
    grading: {
      task1Score: 7.5,
      task2Score: 7.5,
      task1Comment: "Diễn đạt súc tích, từ vựng so sánh tự nhiên.",
      task2Comment: "Lập luận phản biện sắc bén, liên kết đoạn mượt mà.",
      generalFeedback: "Xuất sắc! Duy trì độ chính xác ngữ pháp ở phần kết bài.",
    },
    writingEssays: ESSAY_SETS.strong,
  },
  {
    index: 5,
    studentIndex: 4, // Phạm Gia Huy (K14) -> 6.0
    examIndex: 2,
    assignmentIndex: 2,
    submittedOffsetMs: 10 * DAY_MS,
    listeningRaw: 3,
    readingRaw: 3,
    rotationSeed: 5,
    grading: {
      task1Score: 5.5,
      task2Score: 5.5,
      task1Comment: "Nêu được các bước chính, cần dùng thêm bị động.",
      task2Comment: "Thân bài 2 hơi ngắn so với thân bài 1.",
      generalFeedback: "Chú ý phân bổ đều thời gian cho cả hai thân bài Task 2.",
    },
    writingEssays: ESSAY_SETS.foundation,
  },
  {
    index: 6,
    studentIndex: 1, // Nguyễn Minh Anh (K14) -> 7.5
    examIndex: 2,
    assignmentIndex: 2,
    submittedOffsetMs: 9 * DAY_MS,
    listeningRaw: 5,
    readingRaw: 6,
    rotationSeed: 6,
    grading: {
      task1Score: 7.0,
      task2Score: 7.0,
      task1Comment: "Mô tả quy trình tuần tự và chính xác.",
      task2Comment: "Phát triển ý sâu, kiểm soát tốt từ vựng chuyên ngành.",
      generalFeedback: "Tiến bộ rõ rệt (+0.5 Band Writing so với đề trước).",
    },
    writingEssays: ESSAY_SETS.strong,
  },
  {
    index: 7,
    studentIndex: 5, // Hoàng Khánh Linh (K14) -> 7.0
    examIndex: 3,
    assignmentIndex: 3,
    submittedOffsetMs: 8 * DAY_MS,
    listeningRaw: 4,
    readingRaw: 5,
    rotationSeed: 7,
    grading: {
      task1Score: 6.5,
      task2Score: 6.5,
      task1Comment: "Chọn lọc thông tin tốt, tránh lặp từ.",
      task2Comment: "Cấu trúc bài cân đối, lập luận thuyết phục.",
      generalFeedback: "Ổn định ở mức Band 6.5–7.0.",
    },
    writingEssays: ESSAY_SETS.mid,
  },
  {
    index: 8,
    studentIndex: 8, // Bùi Tuấn Kiệt (K15) -> 5.0
    examIndex: 1,
    assignmentIndex: 4,
    submittedOffsetMs: 7 * DAY_MS,
    listeningRaw: 2,
    readingRaw: 2,
    rotationSeed: 8,
    grading: {
      task1Score: 5.0,
      task2Score: 5.0,
      task1Comment: "Bài viết còn ngắn, cần nêu rõ số liệu mở đầu và kết thúc.",
      task2Comment: "Ý chính rõ nhưng từ vựng còn đơn giản và lặp lại.",
      generalFeedback: "Tập trung củng cố câu ghép và vốn từ vựng chủ đề đô thị.",
    },
    writingEssays: ESSAY_SETS.foundation,
  },
  {
    index: 9,
    studentIndex: 6, // Vũ Đức Minh (K14) -> 5.5
    examIndex: 1,
    assignmentIndex: 1,
    submittedOffsetMs: 6 * DAY_MS,
    listeningRaw: 3,
    readingRaw: 2,
    rotationSeed: 9,
    grading: {
      task1Score: 5.5,
      task2Score: 5.5,
      task1Comment: "Có nhóm số liệu nhưng còn sai chính tả vài từ khóa.",
      task2Comment: "Cần làm rõ lập trường ở phần mở bài.",
      generalFeedback: "Cần luyện thêm Reading True/False/Not Given để kéo Overall.",
    },
    writingEssays: ESSAY_SETS.foundation,
  },
  {
    index: 10,
    studentIndex: 9, // Đỗ Phương Nhi (K15) -> 6.0
    examIndex: 1,
    assignmentIndex: 4,
    submittedOffsetMs: 5 * DAY_MS,
    listeningRaw: 4,
    readingRaw: 3,
    rotationSeed: 10,
    grading: {
      task1Score: 5.5,
      task2Score: 5.5,
      task1Comment: "Tổng quan tốt, các đoạn thân bài có so sánh hợp lý.",
      task2Comment: "Độ dài đạt chuẩn, cần kiểm tra lại giới từ.",
      generalFeedback: "Listening rất ổn, cải thiện Writing lên 6.0 sẽ đạt mục tiêu.",
    },
    writingEssays: ESSAY_SETS.mid,
  },
  {
    index: 11,
    studentIndex: 7, // Đặng Ngọc Hà (K15) -> 6.5
    examIndex: 1,
    assignmentIndex: 4,
    submittedOffsetMs: 4 * DAY_MS,
    listeningRaw: 4,
    readingRaw: 4,
    rotationSeed: 11,
    grading: {
      task1Score: 6.0,
      task2Score: 6.0,
      task1Comment: "Dùng động từ mô tả xu hướng đa dạng hơn trước.",
      task2Comment: "Ví dụ thực tế thuyết phục, ngữ pháp chắc chắn.",
      generalFeedback: "Đạt mục tiêu Band 6.5 của lớp K15!",
    },
    writingEssays: ESSAY_SETS.mid,
  },
  {
    index: 12,
    studentIndex: 10, // Ngô Quang Dũng (K15) -> 6.0
    examIndex: 2,
    assignmentIndex: 5,
    submittedOffsetMs: 3 * DAY_MS + 6 * HOUR_MS,
    listeningRaw: 4,
    readingRaw: 3,
    rotationSeed: 12,
    grading: {
      task1Score: 6.0,
      task2Score: 6.0,
      task1Comment: "Trình bày đúng trình tự tái chế thủy tinh.",
      task2Comment: "Cấu trúc bài viết rõ ràng, từ nối hợp lý.",
      generalFeedback: "Tiến độ ổn định, có thể thử sức thêm đề nâng cao.",
    },
    writingEssays: ESSAY_SETS.mid,
  },
  {
    index: 13,
    studentIndex: 5, // Hoàng Khánh Linh (K14) -> 7.0
    examIndex: 2,
    assignmentIndex: 2,
    submittedOffsetMs: 3 * DAY_MS,
    listeningRaw: 5,
    readingRaw: 4,
    rotationSeed: 13,
    grading: {
      task1Score: 6.5,
      task2Score: 7.0,
      task1Comment: "Mạch lạc, rõ các bước xử lý nhiệt.",
      task2Comment: "Phân tích cân bằng cả lợi ích và rủi ro của AI.",
      generalFeedback: "Task 2 đạt Band 7.0 rất tốt.",
    },
    writingEssays: ESSAY_SETS.strong,
  },

  // Top 5 newest (-24h to -2h): 2 graded + 3 pending Writing (including 1 suspicious)
  {
    index: 14,
    studentIndex: 2, // Trần Quốc Bảo (K14) -> 7.0 (Graded, #5 newest)
    examIndex: 1,
    assignmentIndex: 1,
    submittedOffsetMs: 24 * HOUR_MS,
    listeningRaw: 5,
    readingRaw: 4,
    rotationSeed: 14,
    grading: {
      task1Score: 6.5,
      task2Score: 7.0,
      task1Comment: "Biểu đồ đường phân tích đủ các mốc 2010–2016–2024.",
      task2Comment: "Lập luận sắc nét về lộ trình phát triển giao thông công cộng.",
      generalFeedback: "Đạt mục tiêu Band 7.0 của khóa K14.",
    },
    writingEssays: ESSAY_SETS.strong,
  },
  {
    index: 15,
    studentIndex: 1, // Nguyễn Minh Anh (K14) -> 8.0 (Graded, #4 newest)
    examIndex: 1,
    assignmentIndex: 1,
    submittedOffsetMs: 18 * HOUR_MS,
    listeningRaw: 6,
    readingRaw: 5,
    rotationSeed: 15,
    grading: {
      task1Score: 7.0,
      task2Score: 7.5,
      task1Comment: "So sánh tỷ lệ giữa 3 quốc gia rất chính xác và cô đọng.",
      task2Comment: "Từ vựng học thuật tinh tế, lập luận thuyết phục toàn diện.",
      generalFeedback: "Vượt mục tiêu 7.5 để chạm mốc Band 8.0 Overall.",
    },
    writingEssays: ESSAY_SETS.strong,
  },
  {
    index: 16,
    studentIndex: 3, // Lê Thảo Vy (K14) -> Pending Writing (#3 newest)
    examIndex: 1,
    assignmentIndex: 1,
    submittedOffsetMs: 6 * HOUR_MS,
    listeningRaw: 6,
    readingRaw: 5,
    rotationSeed: 16,
    writingEssays: ESSAY_SETS.strong,
  },
  {
    index: 17,
    studentIndex: 4, // Phạm Gia Huy (K14) -> Pending Writing + SUSPICIOUS (#2 newest)
    examIndex: 1,
    assignmentIndex: 1,
    submittedOffsetMs: 4 * HOUR_MS,
    listeningRaw: 3,
    readingRaw: 3,
    rotationSeed: 17,
    suspicious: true,
    events: ["TAB_SWITCH", "TAB_SWITCH", "FULLSCREEN_EXIT", "PASTE"],
    writingEssays: ESSAY_SETS.mid,
  },
  {
    index: 18,
    studentIndex: 8, // Bùi Tuấn Kiệt (K15) -> Pending Writing (#1 newest)
    examIndex: 2,
    assignmentIndex: 5,
    submittedOffsetMs: 2 * HOUR_MS,
    listeningRaw: 3,
    readingRaw: 3,
    rotationSeed: 18,
    writingEssays: ESSAY_SETS.foundation,
  },
];

/**
 * Deterministic answer builder matching target raw counts for Listening & Reading
 * while rotating which specific questions are answered wrong across attempts so
 * `getExamAnalytics().hardestQuestions` reflects genuine question-level difficulty.
 */
export function buildAttemptAnswersForRawTargets(
  exam: BuiltExamDocumentInput,
  listeningRawTarget: number,
  readingRawTarget: number,
  rotationSeed: number,
  writingEssays: { task1: string; task2: string },
  savedAt: Date
): IAttemptAnswer[] {
  const answers: IAttemptAnswer[] = [];

  const listeningQs: Array<{ _id: Types.ObjectId; acceptedAnswers: string[] }> = [];
  const readingQs: Array<{ _id: Types.ObjectId; acceptedAnswers: string[] }> = [];
  let writingTask1QId: Types.ObjectId | null = null;
  let writingTask2QId: Types.ObjectId | null = null;

  for (const section of exam.sections) {
    for (const group of section.questionGroups) {
      for (const q of group.questions) {
        if (section.skill === "listening") {
          listeningQs.push(q);
        } else if (section.skill === "reading") {
          readingQs.push(q);
        } else if (group.groupType === "writing_task_1") {
          writingTask1QId = q._id;
        } else if (group.groupType === "writing_task_2") {
          writingTask2QId = q._id;
        }
      }
    }
  }

  const pickCorrectIndexes = (total: number, target: number, seed: number): Set<number> => {
    const clamped = Math.max(0, Math.min(total, target));
    const chosen = new Set<number>();
    for (let offset = 0; offset < clamped; offset += 1) {
      chosen.add((seed + offset) % total);
    }
    return chosen;
  };

  const listeningCorrect = pickCorrectIndexes(listeningQs.length, listeningRawTarget, rotationSeed);
  listeningQs.forEach((q, idx) => {
    const isCorrect = listeningCorrect.has(idx);
    const value = isCorrect
      ? (q.acceptedAnswers[0] ?? "")
      : (exam.wrongAnswersByQuestionId.get(q._id.toString()) ?? "wrong");
    answers.push({ questionId: q._id, value, savedAt });
  });

  const readingCorrect = pickCorrectIndexes(readingQs.length, readingRawTarget, rotationSeed + 1);
  readingQs.forEach((q, idx) => {
    const isCorrect = readingCorrect.has(idx);
    const value = isCorrect
      ? (q.acceptedAnswers[0] ?? "")
      : (exam.wrongAnswersByQuestionId.get(q._id.toString()) ?? "wrong");
    answers.push({ questionId: q._id, value, savedAt });
  });

  if (writingTask1QId) {
    answers.push({ questionId: writingTask1QId, value: writingEssays.task1, savedAt });
  }
  if (writingTask2QId) {
    answers.push({ questionId: writingTask2QId, value: writingEssays.task2, savedAt });
  }

  return answers;
}

export interface E2ECleanupPredicates {
  userFilter: Record<string, unknown>;
  examFilter: Record<string, unknown>;
  classFilter: Record<string, unknown>;
  collectionRootFilter: Record<string, unknown>;
  questionFilter: Record<string, unknown>;
  mediaFilter: Record<string, unknown>;
  warningReasonRegex: RegExp;
}

const E2E_PREFIX_REGEX = /^E2E(?:[^a-z0-9]|_|$)/i;
const E2E_TOKEN_REGEX = /(?:^|[^a-z0-9])E2E(?:[^a-z0-9]|_|$)/i;

export function buildE2ECleanupPredicates(): E2ECleanupPredicates {
  return {
    userFilter: { email: /@e2e\.test$/i },
    examFilter: {
      $or: [{ title: E2E_PREFIX_REGEX }, { description: E2E_TOKEN_REGEX }],
    },
    classFilter: {
      $or: [
        { name: E2E_PREFIX_REGEX },
        { name: /^Hidden (Score|Raw) Class\b/i },
        { description: E2E_TOKEN_REGEX },
      ],
    },
    collectionRootFilter: { name: E2E_PREFIX_REGEX },
    questionFilter: {
      $or: [
        { instructions: E2E_TOKEN_REGEX },
        { "questions.prompt": /(?:^|[^a-z0-9])E2E(?:[^a-z0-9]|_|$)|\[e2e-/i },
      ],
    },
    mediaFilter: { originalName: /^e2e-/i },
    warningReasonRegex: /Nhắc nhở E2E(?:[^a-z0-9]|_|$)/i,
  };
}

export interface CleanE2EResult {
  deletedExamEvents: number;
  deletedWritingReviews: number;
  deletedAttempts: number;
  deletedWarnings: number;
  deletedAssignments: number;
  deletedClasses: number;
  deletedExams: number;
  deletedCollections: number;
  deletedQuestions: number;
  deletedMedia: number;
  deletedUsers: number;
}

/**
 * Removes ephemeral Playwright E2E artifacts and cascades cleanly across
 * dependent collections without touching `seed.ts` baseline or `seed-demo.ts` records.
 */
export async function cleanE2ERecords(): Promise<CleanE2EResult> {
  const predicates = buildE2ECleanupPredicates();

  const [e2eUsers, e2eExams, e2eClasses, rootCollections, e2eQuestions, e2eMedia] =
    await Promise.all([
      UserModel.find(predicates.userFilter).select("_id").lean(),
      ExamModel.find(predicates.examFilter).select("_id").lean(),
      ClassModel.find(predicates.classFilter).select("_id").lean(),
      CollectionModel.find(predicates.collectionRootFilter).select("_id").lean(),
      QuestionModel.find(predicates.questionFilter).select("_id").lean(),
      MediaModel.find(predicates.mediaFilter).select("_id").lean(),
    ]);

  const e2eUserIds = e2eUsers.map((d) => d._id);
  const e2eExamIds = e2eExams.map((d) => d._id);
  const e2eClassIds = e2eClasses.map((d) => d._id);
  const e2eQuestionIds = e2eQuestions.map((d) => d._id);
  const e2eMediaIds = e2eMedia.map((d) => d._id);

  // BFS traversal to include descendant collections (e.g. `Child sub-...` under `E2E Collection`)
  const collectionIdMap = new Map<string, Types.ObjectId>();
  let frontier = rootCollections.map((d) => d._id);
  for (const id of frontier) {
    collectionIdMap.set(id.toString(), id);
  }
  while (frontier.length > 0) {
    const children = await CollectionModel.find({ parentId: { $in: frontier } })
      .select("_id")
      .lean();
    const nextFrontier: Types.ObjectId[] = [];
    for (const child of children) {
      const key = child._id.toString();
      if (!collectionIdMap.has(key)) {
        collectionIdMap.set(key, child._id);
        nextFrontier.push(child._id);
      }
    }
    frontier = nextFrontier;
  }
  const e2eCollectionIds = [...collectionIdMap.values()];

  const assignmentOr: Record<string, unknown>[] = [];
  if (e2eExamIds.length > 0) assignmentOr.push({ examId: { $in: e2eExamIds } });
  if (e2eClassIds.length > 0) assignmentOr.push({ classId: { $in: e2eClassIds } });
  if (e2eUserIds.length > 0) assignmentOr.push({ studentId: { $in: e2eUserIds } });

  const e2eAssignments =
    assignmentOr.length > 0
      ? await AssignmentModel.find({ $or: assignmentOr }).select("_id").lean()
      : [];
  const e2eAssignmentIds = e2eAssignments.map((d) => d._id);

  const attemptOr: Record<string, unknown>[] = [];
  if (e2eUserIds.length > 0) attemptOr.push({ studentId: { $in: e2eUserIds } });
  if (e2eExamIds.length > 0) attemptOr.push({ examId: { $in: e2eExamIds } });
  if (e2eAssignmentIds.length > 0) attemptOr.push({ assignmentId: { $in: e2eAssignmentIds } });

  const e2eAttempts =
    attemptOr.length > 0
      ? await AttemptModel.find({ $or: attemptOr }).select("_id").lean()
      : [];
  const e2eAttemptIds = e2eAttempts.map((d) => d._id);

  const eventOr: Record<string, unknown>[] = [];
  if (e2eAttemptIds.length > 0) eventOr.push({ attemptId: { $in: e2eAttemptIds } });
  if (e2eUserIds.length > 0) eventOr.push({ studentId: { $in: e2eUserIds } });

  const warningOr: Record<string, unknown>[] = [{ reason: predicates.warningReasonRegex }];
  if (e2eUserIds.length > 0) warningOr.push({ studentId: { $in: e2eUserIds } });
  if (e2eClassIds.length > 0) warningOr.push({ classId: { $in: e2eClassIds } });
  if (e2eAssignmentIds.length > 0) warningOr.push({ assignmentId: { $in: e2eAssignmentIds } });

  const deletedExamEvents =
    eventOr.length > 0 ? ((await ExamEventModel.deleteMany({ $or: eventOr })).deletedCount ?? 0) : 0;
  const deletedWritingReviews =
    eventOr.length > 0
      ? ((await WritingReviewModel.deleteMany({ $or: eventOr })).deletedCount ?? 0)
      : 0;
  const deletedAttempts =
    e2eAttemptIds.length > 0
      ? ((await AttemptModel.deleteMany({ _id: { $in: e2eAttemptIds } })).deletedCount ?? 0)
      : 0;
  const deletedWarnings =
    (await StudentWarningModel.deleteMany({ $or: warningOr })).deletedCount ?? 0;
  const deletedAssignments =
    e2eAssignmentIds.length > 0
      ? ((await AssignmentModel.deleteMany({ _id: { $in: e2eAssignmentIds } })).deletedCount ?? 0)
      : 0;
  const deletedClasses =
    e2eClassIds.length > 0
      ? ((await ClassModel.deleteMany({ _id: { $in: e2eClassIds } })).deletedCount ?? 0)
      : 0;
  if (e2eUserIds.length > 0) {
    await ClassModel.updateMany({}, { $pull: { students: { $in: e2eUserIds } } });
  }
  const deletedExams =
    e2eExamIds.length > 0
      ? ((await ExamModel.deleteMany({ _id: { $in: e2eExamIds } })).deletedCount ?? 0)
      : 0;
  const deletedCollections =
    e2eCollectionIds.length > 0
      ? ((await CollectionModel.deleteMany({ _id: { $in: e2eCollectionIds } })).deletedCount ?? 0)
      : 0;
  const deletedQuestions =
    e2eQuestionIds.length > 0
      ? ((await QuestionModel.deleteMany({ _id: { $in: e2eQuestionIds } })).deletedCount ?? 0)
      : 0;
  const deletedMedia =
    e2eMediaIds.length > 0
      ? ((await MediaModel.deleteMany({ _id: { $in: e2eMediaIds } })).deletedCount ?? 0)
      : 0;
  const deletedUsers =
    e2eUserIds.length > 0
      ? ((await UserModel.deleteMany({ _id: { $in: e2eUserIds } })).deletedCount ?? 0)
      : 0;

  return {
    deletedExamEvents,
    deletedWritingReviews,
    deletedAttempts,
    deletedWarnings,
    deletedAssignments,
    deletedClasses,
    deletedExams,
    deletedCollections,
    deletedQuestions,
    deletedMedia,
    deletedUsers,
  };
}

export interface SeedDemoSummary {
  teacherId: string;
  studentsCount: number;
  classesCount: number;
  bankGroupsCount: number;
  examsCount: number;
  assignmentsCount: number;
  attemptsCount: number;
  pendingWritingCount: number;
  gradedWritingCount: number;
  suspiciousCount: number;
  eventsCount: number;
}

async function seedPracticeExamples(
  template: BuiltExamDocumentInput,
  teacherId: Types.ObjectId,
  studentId: Types.ObjectId,
  classId: Types.ObjectId,
  nowMs: number
): Promise<{ exams: number; attempts: number; assignments: number; pendingWriting: number }> {
  const examples = [
    { index: 1, skill: "reading", title: "Luyện đọc về năng lượng tái tạo", hidden: false },
    { index: 2, skill: "writing", title: "Luyện Writing Task 2 · Giao thông đô thị", hidden: false },
    { index: 3, skill: "reading", title: "Bài luyện Reading trên lớp · Chờ công bố điểm", hidden: true },
    { index: 4, skill: "writing", title: "Luyện Writing · Mô tả biểu đồ", hidden: false },
  ] as const;

  for (const example of examples) {
    const examId = demoId("practice-exam", example.index);
    const sections = template.sections.filter((section) => section.skill === example.skill);
    const submittedAt = new Date(nowMs - (example.index === 2 ? 51 : example.index === 4 ? 32 : example.index * 3) * HOUR_MS);
    const startedAt = new Date(submittedAt.getTime() - 15 * 60 * 1000);
    const createdAt = new Date(nowMs - 8 * DAY_MS);
    const exam = {
      _id: examId,
      kind: "practice" as const,
      scoringMode: "raw" as const,
      status: "published" as const,
      title: example.title,
      createdBy: teacherId,
      createdAt,
      updatedAt: createdAt,
      sections,
      durationMinutes: 30,
      difficulty: "intermediate",
      targetBandRange: { min: 5.5, max: 7 },
      postSubmissionResources: example.skill === "reading" ? {
        solutionNotes: "Đọc lại từ khóa, tìm cách diễn đạt tương đương và đối chiếu với câu hỏi.",
        vocabularyItems: [{ word: "renewable", meaning: "có thể tái tạo" }],
      } : { solutionNotes: "Nêu lập trường rõ ràng và dùng một ví dụ cụ thể cho mỗi luận điểm." },
    };
    await ExamModel.updateOne({ _id: examId }, { $set: exam }, { upsert: true, timestamps: false });

    const assignmentId = example.hidden ? demoId("practice-assignment", example.index) : undefined;
    if (assignmentId) {
      await AssignmentModel.updateOne(
        { _id: assignmentId },
        { $set: {
          examId, teacherId, classId, assignedAt: createdAt,
          deadline: new Date(nowMs + DAY_MS), status: "active", showScoreAfterSubmit: false,
        } },
        { upsert: true }
      );
    }

    const answers = sections.flatMap((section) => section.questionGroups.flatMap((group) =>
      group.questions.map((question) => ({
        questionId: question._id,
        value: example.skill === "writing"
          ? (group.groupType === "writing_task_1" ? ESSAY_SETS.mid.task1 : ESSAY_SETS.mid.task2)
          : question.questionNumber % 3 === 0 ? "" : (question.acceptedAnswers[0] ?? ""),
        savedAt: submittedAt,
      }))
    ));
    const rawExam = exam as unknown as RawExamObject;
    const snapshot = buildResultDetails(rawExam, answers);
    const { readingGrouped } = collectExamQuestionBuckets(rawExam);
    const objective = gradeGroupedQuestionsDetailed(answers, readingGrouped);
    const attemptId = demoId("practice-attempt", example.index);
    await AttemptModel.updateOne(
      { _id: attemptId },
      { $set: {
        examId, studentId, ...(assignmentId ? { assignmentId } : {}),
        status: "submitted", startedAt, submittedAt, createdAt: startedAt, updatedAt: submittedAt,
        expiresAt: new Date(startedAt.getTime() + 30 * 60 * 1000),
        examKind: "practice", scoringMode: "raw", skills: [example.skill],
        answers, resultDetails: snapshot.details, questionCount: snapshot.questionCount,
        totalPoints: snapshot.totalPoints, scores: example.skill === "reading" ? { readingRaw: objective.rawScore } : {},
        correctCount: objective.correctCount, wrongCount: objective.wrongCount, blankCount: objective.blankCount,
      } },
      { upsert: true, timestamps: false }
    );
  }
  return {
    exams: examples.length,
    attempts: examples.length,
    assignments: examples.filter((example) => example.hidden).length,
    pendingWriting: examples.filter((example) => example.skill === "writing").length,
  };
}

export async function seedDemoData(nowMs: number = Date.now()): Promise<SeedDemoSummary> {
  const teacher = await UserModel.findOne({ email: DEMO_TEACHER_EMAIL }).select("_id email");
  if (!teacher) {
    throw new Error(
      `Không tìm thấy tài khoản ${DEMO_TEACHER_EMAIL}. Run "pnpm --dir backend/api run seed" first.`
    );
  }
  const admin = await UserModel.findOne({ email: "admin@ielts.com", role: "admin" }).select("_id");

  // 1. Upsert 10 Vietnamese students
  const passwordHash = await bcrypt.hash("DemoStudent@123", SALT_ROUNDS);
  const studentIdByIndex = new Map<number, Types.ObjectId>();

  for (const spec of DEMO_STUDENTS) {
    const id = demoId("student", spec.index);
    const user = await UserModel.findOneAndUpdate(
      { email: spec.email },
      {
        $set: {
          passwordHash,
          fullName: spec.fullName,
          role: "student",
          status: "active",
          accountTier: "free",
          targetBand: spec.targetBand,
          examDate: new Date(nowMs + (32 + spec.index * 3) * DAY_MS),
          lastLoginAt: new Date(nowMs - (spec.index <= 4 ? 0.1 : spec.index) * DAY_MS),
          lastActiveAt: new Date(nowMs - (spec.index <= 4 ? 0.05 : spec.index + 4) * DAY_MS),
        },
        $setOnInsert: { _id: id },
      },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
    );
    if (!user) {
      throw new Error(`Không thể upsert học sinh demo ${spec.email}`);
    }
    studentIdByIndex.set(spec.index, user._id);
  }

  await UserModel.updateOne(
    { _id: demoId("pending-enrollment", 1) },
    {
      $set: {
        email: "demo.tran-gia-anh@ielts.vn",
        fullName: "Trần Gia Anh",
        passwordHash,
        role: "student",
        status: "pending",
        pendingClassCode: DEMO_CLASSES[0].code,
        createdAt: new Date(nowMs - 30 * HOUR_MS),
      },
    },
    { upsert: true, timestamps: false }
  );

  // 2. Upsert 3 Vietnamese classes with explicit past createdAt (-20d..-16d)
  const classIdByIndex = new Map<number, Types.ObjectId>();
  for (const clsSpec of DEMO_CLASSES) {
    if (!DEMO_CLASS_CODE_REGEX.test(clsSpec.code)) {
      throw new Error(`Mã lớp demo không hợp lệ theo CLASS_CODE_ALPHABET: ${clsSpec.code}`);
    }
    const clsId = demoId("class", clsSpec.index);
    const createdAt = new Date(nowMs - clsSpec.ageDays * DAY_MS);
    const studentIds = clsSpec.studentIndexes.map((idx) => {
      const sId = studentIdByIndex.get(idx);
      if (!sId) throw new Error(`Thiếu student index ${idx}`);
      return sId;
    });

    const cls = await ClassModel.findOneAndUpdate(
      { _id: clsId },
      {
        $set: {
          name: clsSpec.name,
          code: clsSpec.code,
          description: clsSpec.description,
          teacherId: teacher._id,
          students: studentIds,
          targetBand: [7, 5.5, 6.5][clsSpec.index - 1],
          level: ["Chuyên sâu", "Nền tảng", "Chuyên đề"][clsSpec.index - 1],
          startDate: createdAt,
          endDate: new Date(nowMs + 26 * DAY_MS),
          status: "active",
          lastActivityAt: new Date(nowMs - (clsSpec.index === 3 ? 16 : clsSpec.index) * DAY_MS),
          schedule: {
            daysOfWeek: clsSpec.index === 1 ? [2, 4, 6] : [1, 3, 5],
            startTime: "19:00",
            endTime: "20:30",
            timezone: "Asia/Ho_Chi_Minh",
            nextSessionAt: new Date(nowMs + clsSpec.index * HOUR_MS),
          },
          createdAt,
          updatedAt: createdAt,
        },
      },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true, timestamps: false }
    );
    if (!cls) {
      throw new Error(`Không thể upsert lớp demo ${clsSpec.name}`);
    }
    classIdByIndex.set(clsSpec.index, cls._id);
  }

  // 3. Build 3 published IELTS mock exams + upsert question bank groups
  const exams = buildDemoExamDocuments(teacher._id, nowMs);
  const examByIndex = new Map<number, BuiltExamDocumentInput>();
  let bankGroupsCount = 0;

  for (const exam of exams) {
    examByIndex.set(exam.seedIndex, exam);

    // Seed corresponding bank entries deterministically
    const seedSource = fixExamSectionQuestionConfigs(buildDemoExamSeeds()).find(
      (s) => s.index === exam.seedIndex
    );
    if (seedSource) {
      for (const sec of seedSource.sections) {
        for (const grp of sec.groups) {
          bankGroupsCount += 1;
          const bankId = demoId("bank-group", grp.bankIndex);
          await QuestionModel.findOneAndUpdate(
            { _id: bankId },
            {
              $set: {
                skill: grp.skill,
                part: grp.part,
                groupType: grp.groupType,
                instructions: grp.instructions,
                config: grp.config,
                questions: grp.questions.map((q, qIdx) => ({
                  _id: demoId(`bank-q-${grp.bankIndex}`, qIdx + 1),
                  prompt: q.prompt,
                  acceptedAnswers: q.acceptedAnswers,
                  points: 1,
                  ...(q.explanation ? { explanation: q.explanation } : {}),
                })),
                createdBy: teacher._id,
                createdAt: exam.createdAt,
                updatedAt: exam.createdAt,
              },
            },
            { upsert: true, returnDocument: "after", setDefaultsOnInsert: true, timestamps: false }
          );
        }
      }
    }

    const { seedIndex: _seedIdx, wrongAnswersByQuestionId: _unused, ...persistedExam } = exam;
    await ExamModel.findOneAndUpdate(
      { _id: exam._id },
      {
        $set: {
          ...persistedExam,
          difficulty: exam.seedIndex === 2 ? "intermediate" : "advanced",
          targetBandRange: exam.seedIndex === 2 ? { min: 5.5, max: 7 } : { min: 6.5, max: 8.5 },
        },
      },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true, timestamps: false }
    );
  }

  // 4. Upsert active Assignments for K14 and K15 (K16 remains empty)
  const assignmentSpecs = [
    { index: 1, examIndex: 1, classIndex: 1, deadlineDays: 2, assignedAgeDays: 14 },
    { index: 2, examIndex: 2, classIndex: 1, deadlineDays: -1, assignedAgeDays: 15 },
    { index: 3, examIndex: 3, classIndex: 1, deadlineDays: 30, assignedAgeDays: 16 },
    { index: 4, examIndex: 1, classIndex: 2, deadlineDays: 18, assignedAgeDays: 14 },
    { index: 5, examIndex: 2, classIndex: 2, deadlineDays: 25, assignedAgeDays: 15 },
  ];
  const assignmentIdByIndex = new Map<number, Types.ObjectId>();

  for (const spec of assignmentSpecs) {
    const aId = demoId("assignment", spec.index);
    const exam = examByIndex.get(spec.examIndex)!;
    const classId = classIdByIndex.get(spec.classIndex)!;
    const assignedAt = new Date(nowMs - spec.assignedAgeDays * DAY_MS);
    const deadline = new Date(nowMs + spec.deadlineDays * DAY_MS);

    await AssignmentModel.findOneAndUpdate(
      { _id: aId },
      {
        $set: {
          examId: exam._id,
          teacherId: teacher._id,
          classId,
          assignedAt,
          deadline,
          status: "active",
          maxAttempts: 3,
          shuffleQuestions: false,
          showScoreAfterSubmit: true,
          createdAt: assignedAt,
          updatedAt: assignedAt,
        },
      },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true, timestamps: false }
    );
    assignmentIdByIndex.set(spec.index, aId);
  }

  // 5. Upsert Attempts, WritingReviews, and ExamEvents
  const pendingAttemptIds: Types.ObjectId[] = [];
  let gradedWritingCount = 0;
  let suspiciousCount = 0;
  let eventsCount = 0;

  for (const spec of DEMO_ATTEMPT_SPECS) {
    const attemptId = demoId("attempt", spec.index);
    const studentId = studentIdByIndex.get(spec.studentIndex)!;
    const exam = examByIndex.get(spec.examIndex)!;
    const assignmentId = assignmentIdByIndex.get(spec.assignmentIndex)!;

    const submittedAt = new Date(nowMs - spec.submittedOffsetMs);
    const startedAt = new Date(submittedAt.getTime() - 95 * 60 * 1000);
    const expiresAt = new Date(startedAt.getTime() + exam.durationMinutes * 60 * 1000);

    const answers = buildAttemptAnswersForRawTargets(
      exam,
      spec.listeningRaw,
      spec.readingRaw,
      spec.rotationSeed,
      spec.writingEssays,
      submittedAt
    );

    const rawExamObj = exam as unknown as RawExamObject;
    const buckets = collectExamQuestionBuckets(rawExamObj);
    const lBreakdown = gradeGroupedQuestionsDetailed(answers, buckets.listeningGrouped);
    const rBreakdown = gradeGroupedQuestionsDetailed(answers, buckets.readingGrouped);
    const snapshot = buildResultDetails(rawExamObj, answers);

    const listeningBand = resolveBandScore(
      lBreakdown.rawScore,
      "listening",
      exam.bandConversion
    );
    const readingBand = resolveBandScore(
      rBreakdown.rawScore,
      "reading",
      exam.bandConversion
    );

    const scores: IAttemptScores = {
      listeningRaw: lBreakdown.rawScore,
      listeningBand,
      readingRaw: rBreakdown.rawScore,
      readingBand,
    };

    if (spec.grading) {
      const writingBand = calculateWritingBand(
        spec.grading.task1Score,
        spec.grading.task2Score
      );
      scores.writingTask1Band = spec.grading.task1Score;
      scores.writingTask2Band = spec.grading.task2Score;
      scores.writingBand = writingBand;
      scores.overallBand = calculateOverallBand({
        listening: listeningBand,
        reading: readingBand,
        writing: writingBand,
      });
    }

    const review = spec.index === 17
      ? { status: "pending", riskScore: 78, riskTier: "high", reasonTags: ["PASTE_WRITING", "SCORE_SPIKE"] }
      : spec.index === 9
        ? { status: "confirmed_violation", riskScore: 54, riskTier: "medium", reasonTags: ["PASTE_WRITING"], reviewedBy: admin?._id, reviewedAt: submittedAt, note: "Đã xác minh đoạn văn chép từ nguồn ngoài." }
        : spec.index === 13
          ? { status: "dismissed_false_positive", riskScore: 9, riskTier: "low", reasonTags: ["RELOAD"], reviewedBy: admin?._id, reviewedAt: submittedAt, note: "Học viên tải lại trang khi mạng mất kết nối." }
          : undefined;
    const isSuspicious = Boolean(spec.suspicious) || (review?.riskScore ?? 0) >= 30;
    if (isSuspicious) suspiciousCount += 1;

    await AttemptModel.findOneAndUpdate(
      { _id: attemptId },
      {
        $set: {
          examId: exam._id,
          studentId,
          assignmentId,
          startedAt,
          expiresAt,
          submittedAt,
          isLateSubmission: submittedAt.getTime() > nowMs + assignmentSpecs[spec.assignmentIndex - 1]!.deadlineDays * DAY_MS,
          status: "submitted",
          isSubmitting: false,
          answers,
          scores,
          suspicious: isSuspicious,
          ...(review ? { antiCheatReview: review } : {}),
          questionOrder: [],
          examKind: "mock",
          scoringMode: "band",
          bandConversionSnapshot: exam.bandConversion,
          skills: ["listening", "reading", "writing"],
          questionCount: snapshot.questionCount,
          totalPoints: snapshot.totalPoints,
          correctCount: lBreakdown.correctCount + rBreakdown.correctCount,
          wrongCount: lBreakdown.wrongCount + rBreakdown.wrongCount,
          blankCount: lBreakdown.blankCount + rBreakdown.blankCount,
          resultDetails: snapshot.details,
          createdAt: startedAt,
          updatedAt: submittedAt,
        },
      },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true, timestamps: false }
    );

    if (spec.grading) {
      gradedWritingCount += 1;
      const overallWritingScore = calculateWritingBand(
        spec.grading.task1Score,
        spec.grading.task2Score
      );
      await WritingReviewModel.findOneAndUpdate(
        { attemptId },
        {
          $set: {
            studentId,
            teacherId: teacher._id,
            task1: {
              score: spec.grading.task1Score,
              comment: spec.grading.task1Comment,
              criteria: {
                ta: spec.grading.task1Score,
                cc: Math.min(9, spec.grading.task1Score + 0.5),
                lr: spec.grading.task1Score,
                gra: Math.max(0, spec.grading.task1Score - 0.5),
              },
            },
            task2: {
              score: spec.grading.task2Score,
              comment: spec.grading.task2Comment,
              criteria: {
                tr: spec.grading.task2Score,
                cc: spec.grading.task2Score,
                lr: Math.min(9, spec.grading.task2Score + 0.5),
                gra: Math.max(0, spec.grading.task2Score - 0.5),
              },
            },
            overallWritingScore,
            generalFeedback: spec.grading.generalFeedback,
            errorTags: spec.grading.task1Score < 6 ? ["missing_overview", "word_repetition"] : ["collocation_error"],
            gradedBy: teacher._id,
            gradedAt: new Date(submittedAt.getTime() + HOUR_MS),
            createdAt: submittedAt,
            updatedAt: submittedAt,
          },
          $setOnInsert: { _id: demoId("writing-review", spec.index) },
        },
        { upsert: true, returnDocument: "after", setDefaultsOnInsert: true, timestamps: false }
      );
    } else {
      pendingAttemptIds.push(attemptId);
    }

    // Clear stale events for this attempt and recreate deterministically if suspicious
    await ExamEventModel.deleteMany({ attemptId });
    if (spec.events && spec.events.length > 0) {
      for (let evtIdx = 0; evtIdx < spec.events.length; evtIdx += 1) {
        const evtId = demoId(`event-${spec.index}`, evtIdx + 1);
        const evtTime = new Date(startedAt.getTime() + (evtIdx + 1) * 12 * 60 * 1000);
        await ExamEventModel.findOneAndUpdate(
          { _id: evtId },
          {
            $set: {
              attemptId,
              studentId,
              type: spec.events[evtIdx],
              timestamp: evtTime,
              metadata: { source: "demo-seed", sequence: evtIdx + 1 },
              createdAt: evtTime,
            },
          },
          { upsert: true, returnDocument: "after", setDefaultsOnInsert: true, timestamps: false }
        );
        eventsCount += 1;
      }
    }
  }

  // Ensure pending Writing attempts remain genuinely pending even after manual grading or re-runs
  if (pendingAttemptIds.length > 0) {
    await WritingReviewModel.deleteMany({ attemptId: { $in: pendingAttemptIds } });
  }

  const practiceExamples = await seedPracticeExamples(
    examByIndex.get(1)!, teacher._id, studentIdByIndex.get(6)!, classIdByIndex.get(1)!, nowMs
  );
  await UserModel.updateOne({ _id: teacher._id }, {
    $max: { lastActiveAt: new Date(nowMs - 12 * HOUR_MS) },
  });

  const speakingNotes = [
    { studentIndex: 1, band: 6.5, daysAgo: 9, notes: "Triển khai rõ các ý chính. Chú ý âm cuối khi nói nhanh." },
    { studentIndex: 1, band: 7, daysAgo: 2, notes: "Dẫn dắt tự nhiên hơn và dùng ví dụ sát câu hỏi." },
    { studentIndex: 3, band: 7.5, daysAgo: 3, notes: "Nói liền mạch và mở rộng câu trả lời hợp lý." },
    { studentIndex: 7, band: 5.5, daysAgo: 4, notes: "Ý rõ nhưng còn nhiều khoảng dừng khi tìm từ." },
  ];
  for (const [index, row] of speakingNotes.entries()) {
    await SpeakingEvaluationModel.updateOne(
      { _id: demoId("speaking-evaluation", index + 1) },
      { $set: {
        studentId: studentIdByIndex.get(row.studentIndex),
        classId: classIdByIndex.get(row.studentIndex <= 6 ? 1 : 2),
        teacherId: teacher._id,
        evaluatedAt: new Date(nowMs - row.daysAgo * DAY_MS),
        sessionLabel: "Đánh giá Speaking cuối buổi",
        topic: "Giao thông và môi trường sống",
        overallBand: row.band,
        criteria: { fc: row.band, lr: row.band + 0.5, gra: row.band, p: row.band - 0.5 },
        notes: row.notes,
        nextFocus: "Luyện trả lời Part 2 trong hai phút, thu âm và nghe lại âm cuối.",
      } },
      { upsert: true, runValidators: true }
    );
  }

  return {
    teacherId: teacher._id.toString(),
    studentsCount: DEMO_STUDENTS.length,
    classesCount: DEMO_CLASSES.length,
    bankGroupsCount,
    examsCount: exams.length + practiceExamples.exams,
    assignmentsCount: assignmentSpecs.length + practiceExamples.assignments,
    attemptsCount: DEMO_ATTEMPT_SPECS.length + practiceExamples.attempts,
    pendingWritingCount: pendingAttemptIds.length + practiceExamples.pendingWriting,
    gradedWritingCount,
    suspiciousCount,
    eventsCount,
  };
}

export async function runSeedDemo(
  flags: SeedDemoCliFlags = parseCliFlags(),
  nowMs: number = Date.now()
): Promise<{ cleaned?: CleanE2EResult; seeded?: SeedDemoSummary }> {
  let cleaned: CleanE2EResult | undefined;
  let seeded: SeedDemoSummary | undefined;

  if (flags.cleanE2e) {
    cleaned = await cleanE2ERecords();
  }

  if (!flags.cleanOnly) {
    seeded = await seedDemoData(nowMs);
  }

  return { cleaned, seeded };
}

async function main(): Promise<void> {
  const flags = parseCliFlags();
  await connectDB();
  mongoose.set("debug", false);

  try {
    const result = await runSeedDemo(flags);
    if (result.cleaned) {
      console.log("[seed:demo] Đã dọn dẹp dữ liệu E2E:", result.cleaned);
    }
    if (result.seeded) {
      console.log("[seed:demo] Hoàn tất upsert dữ liệu demo tiếng Việt:", result.seeded);
    }
  } finally {
    await disconnectDB();
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  fileURLToPath(import.meta.url).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  main().catch((error) => {
    console.error("[seed:demo] Thất bại:", error);
    process.exit(1);
  });
}
