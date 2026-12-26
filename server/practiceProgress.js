import { PracticeQuestion, Problem, PracticeQuestionData, Submission, PracticeSubmission } from "./db.js";

function sourceOf(link) {
  return link.questionType || (link.questionId ? "practice" : "global");
}

function reference(link) {
  return sourceOf(link) === "practice" ? link.questionId : link.problemId;
}

export function summarizeExercises(exercises) {
  const distinct = new Map(exercises.map(item => [item.key, item.completed]));
  const questionCount = distinct.size;
  const solvedCount = [...distinct.values()].filter(Boolean).length;
  const completed = questionCount > 0 && solvedCount === questionCount;
  const progress = completed ? 100 : questionCount ? Math.min(99, Math.round(100 * solvedCount / questionCount)) : 0;
  return { questionCount, solvedCount, progress, completed };
}

async function resolveSource(links, source, questions, submissions, userId, details) {
  const ids = links.filter(link => sourceOf(link) === source).map(reference).filter(Boolean);
  if (!ids.length) return new Map();
  const query = questions.find({ _id: { $in: ids }, status: "published" });
  if (details === "counts") query.select("_id");
  if (details === "roadmap") {
    query.select({ _id: 1, difficulty: 1, premiumModule: 1, hiddenTestCases: { $slice: 1 } });
  }
  const [items, accepted] = await Promise.all([
    query.lean(),
    userId ? submissions.distinct("problemId", {
      userId, problemId: { $in: ids }, status: "Accepted",
    }) : [],
  ]);
  const solved = new Set(accepted.map(String));
  return new Map(items.map(item => [String(item._id), {
    key: source + ":" + item._id, question: item, completed: solved.has(String(item._id)),
  }]));
}

// Resolve both banks in batches. The same exercise can be assigned to multiple
// modules, but contributes only once to the path total.
export async function loadExercises(moduleIds, userId, details = "counts") {
  const groups = new Map(moduleIds.map(id => [String(id), new Map()]));
  if (!moduleIds.length) return groups;
  const links = await PracticeQuestion.find({ moduleId: { $in: moduleIds }, status: "active" })
    .sort({ order: 1, createdAt: 1 }).lean();
  const [global, practice] = await Promise.all([
    resolveSource(links, "global", Problem, Submission, userId, details),
    resolveSource(links, "practice", PracticeQuestionData, PracticeSubmission, userId, details),
  ]);
  for (const link of links) {
    const bank = sourceOf(link) === "practice" ? practice : global;
    const exercise = bank.get(String(reference(link)));
    const group = groups.get(String(link.moduleId));
    if (exercise && group && !group.has(exercise.key)) group.set(exercise.key, { ...exercise, link });
  }
  return new Map([...groups].map(([id, entries]) => [id, [...entries.values()]]));
}

export function roadmapDetails(unit, exercises, entitlements) {
  const levels = { Easy: 1, Medium: 2, Hard: 3 };
  const highest = exercises.reduce((rank, { question }) =>
    Math.max(rank, levels[question.difficulty] || 0), 0);
  const level = unit.level || ["", "Beginner", "Intermediate", "Advanced"][highest];
  const canPractice = exercises.some(({ completed, question }) =>
    !completed && question.hiddenTestCases?.length &&
    (!question.premiumModule || entitlements.includes(question.premiumModule)));
  return { level, canPractice };
}

// Count each nonempty module once. Distinct exercises can contribute to
// several module milestones, but only once to the language percentage.
export function summarizeLanguage(units, groups, finals, opened, permissions) {
  const steps = [];
  const exercises = [];
  const assessments = [];
  let moduleCount = 0, completedModules = 0;
  let nextModule = null;
  for (const unit of units) {
    const id = String(unit._id);
    let completed;
    if (unit.moduleType === "final_assessment") {
      if (!finals.has(id)) continue;
      const assessment = finals.get(id);
      completed = assessment.status === "passed";
      steps.push({ id, title: assessment.title || unit.title, moduleType: unit.moduleType, assessment, completed });
      assessments.push({ key: "assessment:" + id, completed });
    } else {
      const assigned = groups.get(id) || [];
      if (!assigned.length) continue;
      const summary = summarizeExercises(assigned);
      completed = summary.completed;
      steps.push({ id, title: unit.title, opened: opened.has(id), ...summary,
        canPractice: roadmapDetails(unit, assigned, permissions).canPractice });
      exercises.push(...assigned);
    }
    moduleCount++;
    if (completed) completedModules++;
    else nextModule ??= unit.title;
  }
  const practice = summarizeExercises(exercises);
  return {
    moduleCount, completedModules, nextModule, steps,
    exerciseCount: practice.questionCount, solvedExercises: practice.solvedCount,
    assessmentCount: assessments.length, passedAssessments: assessments.filter(a => a.completed).length,
    progress: summarizeExercises([...exercises, ...assessments]).progress,
  };
}
