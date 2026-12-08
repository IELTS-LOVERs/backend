import {
  BillingPlanModel,
  type BillingPlanCode,
  type BillingPlanType,
} from "./billing-plan.model.js";

export interface DefaultBillingPlanSeed {
  code: BillingPlanCode;
  name: string;
  type: BillingPlanType;
  durationDays?: number;
  gradingCredits?: number;
  priceVnd: number;
  originalPriceVnd?: number;
  features: string[];
  badge?: string;
  isActive: boolean;
  sortOrder: number;
}

export const DEFAULT_BILLING_PLANS: readonly DefaultBillingPlanSeed[] = [
  {
    code: "PRO_1M",
    name: "PRO 1 tháng",
    type: "subscription",
    durationDays: 30,
    priceVnd: 199_000,
    originalPriceVnd: 299_000,
    features: [
      "Mở toàn bộ quy trình học 4–5 bước Reading & Listening",
      "Tra từ điển inline & Sổ từ vựng SRS không giới hạn",
      "Hạn mức chấm điểm AI Writing & Speaking nâng cao",
      "Mở khóa toàn bộ kho đề luyện tập Premium",
    ],
    isActive: true,
    sortOrder: 1,
  },
  {
    code: "PRO_3M",
    name: "PRO 3 tháng",
    type: "subscription",
    durationDays: 90,
    priceVnd: 499_000,
    originalPriceVnd: 897_000,
    badge: "Phổ biến",
    features: [
      "Toàn bộ quyền lợi PRO trong 90 ngày",
      "Học không giới hạn các khóa video PRO",
      "Hạn mức chấm AI Writing & Speaking gói PRO",
      "Tiết kiệm hơn 16% so với mua lẻ từng tháng",
    ],
    isActive: true,
    sortOrder: 2,
  },
  {
    code: "PRO_6M",
    name: "PRO 6 tháng",
    type: "subscription",
    durationDays: 180,
    priceVnd: 899_000,
    originalPriceVnd: 1_794_000,
    badge: "Tiết kiệm",
    features: [
      "Toàn bộ quyền lợi PRO trong 180 ngày",
      "Học không giới hạn các khóa video PRO",
      "Hạn mức chấm AI Writing & Speaking gói PRO",
      "Tiết kiệm 25% so với gói 1 tháng",
    ],
    isActive: true,
    sortOrder: 3,
  },
  {
    code: "PRO_12M",
    name: "PRO 12 tháng",
    type: "subscription",
    durationDays: 365,
    priceVnd: 1_499_000,
    originalPriceVnd: 3_588_000,
    badge: "Tốt nhất",
    features: [
      "Toàn bộ quyền lợi PRO trọn vẹn 365 ngày",
      "Học không giới hạn các khóa video PRO",
      "Hạn mức chấm AI Writing & Speaking gói PRO",
      "Chỉ ~125.000đ/tháng — tối ưu nhất cho lộ trình dài hạn",
    ],
    isActive: true,
    sortOrder: 4,
  },
  {
    code: "GRADING_1",
    name: "1 lượt Giáo viên chấm chi tiết",
    type: "grading_pack",
    gradingCredits: 1,
    priceVnd: 79_000,
    features: [
      "1 lượt gửi bài Writing hoặc Speaking cho giáo viên IELTS chấm",
      "Nhận nhận xét chi tiết 4 tiêu chí & sửa lỗi trực tiếp",
      "Không hết hạn — dùng bất cứ khi nào cần chấm",
    ],
    isActive: true,
    sortOrder: 5,
  },
  {
    code: "GRADING_5",
    name: "Combo 5 lượt Giáo viên chấm",
    type: "grading_pack",
    gradingCredits: 5,
    priceVnd: 349_000,
    originalPriceVnd: 395_000,
    badge: "Tiết kiệm 12%",
    features: [
      "5 lượt gửi bài Writing hoặc Speaking cho giáo viên IELTS chấm",
      "Nhận nhận xét chi tiết 4 tiêu chí & sửa lỗi trực tiếp",
      "Linh hoạt sử dụng cho cả Writing và Speaking",
    ],
    isActive: true,
    sortOrder: 6,
  },
];

export async function ensureDefaultBillingPlans(): Promise<void> {
  await Promise.all(
    DEFAULT_BILLING_PLANS.map(async (plan) => {
      try {
        await BillingPlanModel.updateOne(
          { code: plan.code },
          { $setOnInsert: plan },
          { upsert: true }
        );
      } catch (err: unknown) {
        const code = (err as { code?: number })?.code;
        if (code !== 11000) throw err;
      }
    })
  );
}
