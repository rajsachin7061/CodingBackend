import { Problem, PracticeQuestionData, Submission, PracticeSubmission } from "./db.js";

async function listBank(source, questions, submissions, userId, modules, gradedOnly) {
  const rows = await questions.find({ status: "published", premiumModule: { $in: modules },
    ...(gradedOnly && { "hiddenTestCases.0": { $exists: true } }) })
    .select("_id title difficulty premiumModule programmingLanguage tags").sort({ title: 1, _id: 1 }).lean();
  if (!rows.length) return [];
  const solved = new Set((await submissions.distinct("problemId", {
    userId, status: "Accepted", problemId: { $in: rows.map(row => row._id) },
  })).map(String));
  return rows.map(row => ({
    id: String(row._id), source, title: row.title, module: row.premiumModule,
    difficulty: row.difficulty, language: row.programmingLanguage || "",
    tags: row.tags || [], solved: solved.has(String(row._id)),
  }));
}

export async function premiumLibrary(userId, modules, gradedOnly = false) {
  // The purchase determines visibility. The bank determines the workspace and submission history.
  const banks = await Promise.all([
    listBank("global", Problem, Submission, userId, modules, gradedOnly),
    listBank("practice", PracticeQuestionData, PracticeSubmission, userId, modules, gradedOnly),
  ]);
  return banks.flat();
}
