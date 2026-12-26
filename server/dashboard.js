import { LearningAttempt, PracticeSubmission, Problem, Submission } from "./db.js";
import { quizPerformance, recommendProblems, suggestPath } from "./recommendations.js";
import { completedAttempts, summarizeAttempts, leaderboard } from "./learning.js";
import { getActiveEntitlements } from "./premiumAccess.js";

import { dayKey } from "./learningDate.js";
import { dailyChallenge } from "./dailyChallenge.js";
export { dayKey };

const dayMs = 86400000;
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);

// Rows are newest first. A repeat solve contributes to activity on its own day.
export function solveActivity(rows, now = new Date()) {
  const today = dayKey(now);
  const latest = new Map();
  const daily = new Map();
  for (const row of rows) {
    const id = row.problemId?.toString() || row.problemSlug;
    if (!id || row.status !== "Accepted") continue;
    if (!latest.has(id)) latest.set(id, row);
    const date = dayKey(row.createdAt || row.updatedAt);
    if (!date || date > today) continue;
    if (!daily.has(date)) daily.set(date, new Set());
    daily.get(date).add(id);
  }
  const activityDates = [...daily.keys()].sort();
  const midnight = Date.parse(today);
  const week = Array.from({ length: 7 }, (_, i) => {
    const date = isoDay(midnight - (6 - i) * dayMs);
    return { date, count: daily.get(date)?.size || 0 };
  });
  let previous, running = 0, longest = 0;
  for (const date of activityDates) {
    const time = Date.parse(date);
    running = time - previous === dayMs ? running + 1 : 1;
    previous = time;
    longest = Math.max(longest, running);
  }
  const todayActive = daily.has(today);
  const current = todayActive || daily.has(isoDay(midnight - dayMs)) ? running : 0;
  return { unique: [...latest.values()], activityDates, week, daily,
    streak: { current, longest, todayActive, activeDays: activityDates.length } };
}

// The catalogue already excludes unpublished, inaccessible and ungraded
// problems. Count each problem once per tag, even when the tag is repeated.
export function codingTopics(catalogue, accepted) {
  const solved = new Set(accepted.map(row => String(row.problemId)));
  const topics = new Map();
  const difficulty = { Easy: 1, Medium: 2, Hard: 3 };
  for (const problem of catalogue) {
    const id = String(problem._id);
    const seen = new Set();
    for (const tag of problem.tags || []) {
      const name = tag.trim().replace(/\s+/g, " ");
      const key = name.toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const topic = topics.get(key) || { name, solved: 0, total: 0, nextId: null };
      topic.total++;
      if (solved.has(id)) topic.solved++;
      else if (!topic.nextId || difficulty[problem.difficulty] < topic.level) {
        topic.nextId = id;
        topic.level = difficulty[problem.difficulty];
      }
      topics.set(key, topic);
    }
  }
  return [...topics.values()].sort((a, b) => a.solved / a.total - b.solved / b.total ||
    b.total - a.total || a.name.localeCompare(b.name))
    .map(({ name, solved, total, nextId }) => ({ name, solved, total, nextId }));
}

// Date keys are IST calendar days. The client shows up to twelve calendar
// months, including this month. Only counts leave the server.
export function activityCalendar(coding, practice, attempts, now) {
  const today = dayKey(now);
  const start = new Date(today);
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - 11);
  const first = isoDay(start);
  const days = new Map();
  function day(date) {
    if (!date || date < first || date > today) return null;
    if (!days.has(date)) days.set(date, { date, coding: 0, practice: 0, quizzes: 0, contests: 0 });
    return days.get(date);
  }
  for (const [key, groups] of [["coding", coding.daily], ["practice", solveActivity(practice, now).daily]]) {
    for (const [date, ids] of groups) {
      const row = day(date);
      if (row) row[key] = ids.size;
    }
  }
  for (const attempt of attempts) {
    if (!attempt.completedAt) continue;
    const row = day(dayKey(attempt.completedAt));
    if (row) row[attempt.contestKey || attempt.category === "Contest" ? "contests" : "quizzes"]++;
  }
  return { today, days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)) };
}

function acceptedRows(model, userId) {
  return model.find({ userId, status: "Accepted" }).select("problemId status createdAt updatedAt").lean();
}

export async function profileActivity(userId) {
  const [rows, practice, attempts] = await Promise.all([
    acceptedRows(Submission, userId), acceptedRows(PracticeSubmission, userId),
    LearningAttempt.find({ userId, completedAt: { $ne: null } }).select("completedAt category contestKey").lean(),
  ]);
  const now = new Date();
  const coding = solveActivity(rows, now);
  return { account: String(userId), streak: coding.streak, week: coding.week,
    calendar: activityCalendar(coding, practice, attempts, now) };
}

function availableProblems(modules) {
  return Problem.find({
    status: "published", premiumModule: { $in: ["", null, ...modules] },
    "hiddenTestCases.0": { $exists: true },
  }).select("title tags difficulty programmingLanguage").sort({ _id: 1 }).lean();
}

// Group retries in the database. A later failed attempt does not erase a solve.
function languageResults(bank, userId) {
  return bank.aggregate([
    { $match: { userId, problemId: { $type: "objectId" }, status: { $in: ["Accepted", "Failed"] } } },
    { $group: { _id: { language: "$language", problem: "$problemId" },
      solved: { $max: { $cond: [{ $eq: ["$status", "Accepted"] }, 1, 0] } } } },
    { $group: { _id: "$_id.language", attempted: { $sum: 1 }, solved: { $sum: "$solved" } } },
  ]);
}

export async function languageSkills(userId) {
  const [global, practice] = await Promise.all([
    languageResults(Submission, userId),
    languageResults(PracticeSubmission, userId),
  ]);
  const languages = new Map();
  for (const { _id, attempted, solved } of [...global, ...practice]) {
    if (!_id) continue;
    const entry = languages.get(_id) || { language: _id, attempted: 0, solved: 0 };
    entry.attempted += attempted;
    entry.solved += solved;
    languages.set(_id, entry);
  }
  return [...languages.values()].sort((a, b) => b.solved - a.solved || a.language.localeCompare(b.language));
}

export async function profileAnalytics(userId) {
  const [skills, accepted, quiz, catalogue] = await Promise.all([
    languageSkills(userId),
    Submission.distinct("problemId", { userId, status: "Accepted" }),
    completedAttempts(userId).then(quizPerformance),
    getActiveEntitlements(userId).then(grants => availableProblems(grants.map(row => row.module))),
  ]);
  return {
    account: String(userId), skills,
    topics: { quiz: quiz.topics, coding: codingTopics(catalogue, accepted.map(problemId => ({ problemId }))) },
    focus: quiz.focus,
  };
}

export async function studentDashboard(userId, settings) {
  const [rows, attempts, grants, ranking, practice] = await Promise.all([
    Submission.find({ userId }).select("problemId problemSlug status language createdAt updatedAt")
      .sort({ createdAt: -1, _id: -1 }).lean(),
    completedAttempts(userId), getActiveEntitlements(userId), leaderboard(settings, false, userId),
    acceptedRows(PracticeSubmission, userId),
  ]);
  const now = new Date();
  const coding = solveActivity(rows, now);
  const { unique, week, streak } = coding;
  const modules = grants.map(row => row.module);
  const stats = summarizeAttempts(attempts);
  const recent = rows.slice(0, 5);
  const [catalogue, quiz, recentProblems] = await Promise.all([
    availableProblems(modules),
    quizPerformance(attempts),
    Problem.find({
      _id: { $in: recent.map(row => row.problemId).filter(Boolean) }, status: "published",
    }).select("title premiumModule").lean(),
  ]);
  const byId = new Map(recentProblems.map(item => [String(item._id), item]));
  const challenge = await dailyChallenge(userId, dayKey(now), {
    accepted: rows.filter(row => row.status === "Accepted"), modules, catalogue,
  });
  const { focus } = quiz;
  const { next, review } = recommendProblems({ catalogue, rows, challenge, focus, now });
  const path = await suggestPath({ userId, modules, rows, focus, next, catalogue });
  return {
    solved: unique.length, streak, week, goal: 3, challenge,
    calendar: activityCalendar(coding, practice, attempts, now),
    accuracy: stats.totalAnswered ? stats.accuracy : null,
    answered: stats.totalAnswered, correct: stats.totalCorrect,
    rank: ranking[0]?.rank ?? null,
    recommendation: next, review, focus, path,
    topics: { quiz: quiz.topics, coding: codingTopics(catalogue, unique) },
    recent: recent.map(row => {
      const problem = byId.get(String(row.problemId));
      const accessible = problem && (!problem.premiumModule || modules.includes(problem.premiumModule));
      return { id: accessible ? String(problem._id) : null,
        title: problem?.title || row.problemSlug || "Unavailable problem",
        status: row.status, language: row.language, date: dayKey(row.createdAt || row.updatedAt) };
    }),
  };
}
