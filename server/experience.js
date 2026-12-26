import { AssessmentAttempt, LearningAttempt, PracticeSubmission, Submission } from "./db.js";

const rates = { coding: 10, practice: 10, quizzes: 2, finals: 50 };
const levelSize = 250;

export function experienceSummary(counts) {
  const sources = Object.entries(rates).map(([key, rate]) => ({
    key, rate, count: counts[key], xp: counts[key] * rate,
  }));
  const total = sources.reduce((sum, source) => sum + source.xp, 0);
  const level = 1 + Math.floor(total / levelSize);
  return { total, level, levelSize, progress: total % levelSize, sources };
}

// Derive XP from account-linked achievements. Reads, retries and language changes
// never award extra XP. The global and practice banks have separate problem IDs.
export async function profileExperience(userId) {
  const accepted = { userId, status: "Accepted", problemId: { $type: "objectId" } };
  const [coding, practice, quizzes, finals] = await Promise.all([
    Submission.distinct("problemId", accepted),
    PracticeSubmission.distinct("problemId", accepted),
    LearningAttempt.distinct("correctIds", {
      userId, completedAt: { $type: "date" }, contestKey: null, category: { $ne: "Contest" },
    }),
    AssessmentAttempt.distinct("moduleId", {
      userId, active: false, completedAt: { $type: "date" }, "result.passed": true,
    }),
  ]);
  return { account: String(userId), ...experienceSummary({
    coding: coding.length, practice: practice.length, quizzes: quizzes.length, finals: finals.length,
  }) };
}
