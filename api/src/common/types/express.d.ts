declare global {
  namespace Express {
    interface Request {
      user?: {
        id: string;
        role: string;
        email: string;
        accountTier?: "free" | "premium";
        teacherMode?: "full" | "grader";
      };
    }
  }
}

export {};
