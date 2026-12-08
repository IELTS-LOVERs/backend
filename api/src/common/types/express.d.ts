declare global {
  namespace Express {
    interface Request {
      rawBody?: Buffer;
      user?: {
        id: string;
        role: string;
        email: string;
        accountTier?: "free" | "premium";
        proExpiresAt?: Date | null;
        proTrialEndsAt?: Date | null;
        gradingCredits?: number;
        teacherMode?: "full" | "grader";
      };
    }
  }
}

export {};
