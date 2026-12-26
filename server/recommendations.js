import { Language, Module, PracticeQuestion, PracticeQuestionData, PracticeSubmission, Question } from "./db.js";
import { levels, targetLevel } from "./dailyChallenge.js";
import { dayKey } from "./learningDate.js";

const normalize = name => {
  const key = String(name || "").trim().toLowerCase();
  if (key === "c++" || key === "c-plus-plus") return "cpp";
  if (key === "js") return "javascript";
  if (key === "py") return "python";
  return key;
};

// Completed attempts arrive newest first. Mixed quizzes use each question's
// category. A repeat replaces the earlier outcome without increasing coverage.
export async function quizPerformance(attempts) {
  const answers = new Map();
  let quizNumber = 0;
  for (const attempt of attempts) {
    if (attempt.contestKey || attempt.category === "Contest") continue;
    quizNumber++;
    const correct = new Set(attempt.correctIds.map(String));
    for (const rawId of attempt.itemIds) {
      const id = String(rawId);
      if (!answers.has(id)) answers.set(id, { correct: correct.has(id), recent: quizNumber <= 10 });
    }
  }
  if (!answers.size) return { topics: [], focus: null };
  const questions = await Question.find({
    _id: { $in: [...answers.keys()] }, section: { $ne: "contest" },
  }).select("category").lean();
  const all = new Map();
  const recent = new Map();
  for (const { _id, category } of questions) {
    const answer = answers.get(String(_id));
    if (!answer || !category) continue;
    for (const buckets of answer.recent ? [all, recent] : [all]) {
      const bucket = buckets.get(category) || { category, correct: 0, total: 0 };
      bucket.total++;
      if (answer.correct) bucket.correct++;
      buckets.set(category, bucket);
    }
  }
  const byAccuracy = (a, b) => a.correct / a.total - b.correct / b.total ||
    b.total - a.total || a.category.localeCompare(b.category);
  const focus = [...recent.values()].sort(byAccuracy)
    .find(b => b.total >= 3 && b.total - b.correct >= 2 && b.correct / b.total < 0.7) || null;
  return { topics: [...all.values()].sort(byAccuracy), focus };
}

export async function quizFocus(attempts) {
  return (await quizPerformance(attempts)).focus;
}

export function recommendProblems({ catalogue, rows, challenge, focus, now }) {
  const byId = new Map(catalogue.map(p => [String(p._id), p]));
  const solved = new Map();
  const failed = new Set();
  for (const row of rows) {
    const id = String(row.problemId);
    if (row.status === "Accepted" && !solved.has(id)) solved.set(id, row);
    if (row.status === "Failed") failed.add(id);
  }
  const target = targetLevel(new Set(solved.keys()), byId);
  const last = [...solved.keys()].find(id => byId.has(id));
  const topic = byId.get(last)?.tags?.[0];
  const today = Date.parse(dayKey(now));
  let next = null, review = null, best = -Infinity;
  for (const problem of catalogue) {
    const id = String(problem._id);
    if (id === challenge?.id) continue;
    const { difficulty, title, tags = [], programmingLanguage } = problem;
    const previous = solved.get(id);
    if (previous) {
      const days = (today - Date.parse(dayKey(previous.createdAt || previous.updatedAt))) / 86400000;
      if (days >= 7 && (!review || days > review.days)) review = { id, title, difficulty, days };
      continue;
    }
    const level = levels.indexOf(difficulty);
    if (level < 0 || level > target) continue;
    const retry = failed.has(id);
    const related = topic && tags.includes(topic);
    const matches = focus && [programmingLanguage, ...tags].some(name => normalize(name) === normalize(focus.category));
    const score = (retry ? 12 : 0) + (matches ? 6 : 0) + (related ? 2 : 0) - (target - level) * 2;
    if (score <= best) continue;
    best = score;
    const reason = retry ? "Try again after an earlier unsuccessful submission."
      : matches ? "Practise " + focus.category + " after your recent quizzes."
      : related ? "Build on your last solve in " + topic + "."
      : target === 0 ? "Practise the fundamentals with an Easy problem."
      : level === target ? "Based on your past solves, try a " + difficulty + " problem."
      : "Reinforce the fundamentals before moving up.";
    next = { id, title, difficulty, topic: related ? topic : tags[0] || null, reason };
  }
  return { next, review };
}

// Only advance past modules for which every active assignment has verified credit.
export async function suggestPath({ userId, modules, rows, focus, next, catalogue }) {
  const languages = await Language.find({}).select("name slug").sort({ order: 1, name: 1 }).lean();
  if (!languages.length) return null;
  const accepted = rows.filter(row => row.status === "Accepted");
  const solved = new Set(accepted.map(row => String(row.problemId)));
  const preferences = [focus?.category, catalogue.find(p => String(p._id) === next?.id)?.programmingLanguage,
    accepted[0]?.language].filter(Boolean).map(normalize);
  const priority = item => {
    const index = preferences.findIndex(key => [normalize(item.name), normalize(item.slug)].includes(key));
    return index < 0 ? preferences.length : index;
  };
  const [units, links] = await Promise.all([
    Module.find({ moduleType: { $ne: "final_assessment" } }).select("languageId title").sort({ order: 1, title: 1 }).lean(),
    PracticeQuestion.find({ status: "active" }).select("moduleId problemId questionId questionType").lean(),
  ]);
  const practiceIds = links.map(link => link.questionId).filter(Boolean);
  const solvedPractice = new Set(userId && practiceIds.length ? (await PracticeSubmission.distinct("problemId", {
    userId, status: "Accepted", problemId: { $in: practiceIds },
  })).map(String) : []);
  const visiblePractice = new Set(practiceIds.length ? (await PracticeQuestionData.find({
    _id: { $in: practiceIds }, status: "published", premiumModule: { $in: ["", null, ...modules] },
  }).select("_id").lean()).map(row => String(row._id)) : []);
  const available = new Set(catalogue.map(item => String(item._id)));
  const byModule = new Map();
  for (const link of links) {
    const key = String(link.moduleId);
    if (!byModule.has(key)) byModule.set(key, []);
    byModule.get(key).push(link);
  }
  for (const language of languages.sort((a, b) => priority(a) - priority(b))) {
    for (const unit of units) {
      if (String(unit.languageId) !== String(language._id)) continue;
      const assigned = byModule.get(String(unit._id)) || [];
      const pending = assigned.filter(link => link.questionId
        ? !solvedPractice.has(String(link.questionId)) : !solved.has(String(link.problemId)));
      if (!pending.length) continue;
      const accessible = pending.some(link => link.questionId
        ? visiblePractice.has(String(link.questionId)) : available.has(String(link.problemId)));
      if (!accessible) break;
      return { name: language.name, slug: language.slug, moduleTitle: unit.title,
        reason: focus && priority(language) === 0 ? "Review your recent quiz topic." :
          priority(language) < preferences.length ? "Continue in a language you’re practising." :
            "Follow the course in order." };
    }
  }
  return null;
}
