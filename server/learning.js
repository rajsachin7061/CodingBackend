import { LearningAttempt, Problem, Question, Submission, User } from "./db.js";

import { hasPremiumAccess } from "./premiumAccess.js";

const error = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const isId = value => typeof value === "string" && /^[a-f0-9]{24}$/i.test(value);
const contestKey = settings => JSON.stringify([
  settings.contestName, settings.startAt, settings.endAt,
  settings.selectedQuestionIds, settings.contestQuestionCount, settings.contestDurationSeconds,
]);

export function contestEnd(settings, now) {
  const deadline = now + settings.contestDurationSeconds * 1000;
  if (!settings.isScheduled) return new Date(deadline);
  const start = settings.startAt ? +new Date(settings.startAt) : -Infinity;
  const end = settings.endAt ? +new Date(settings.endAt) : Infinity;
  if (!(start <= now && now < end)) throw error("This contest is closed.", 403);
  return new Date(Math.min(end, deadline));
}

export async function startAttempt(userId, body, settings) {
  const { category, firstId } = body;
  const contest = category === "__contest__";
  const configured = category === "__configured_quiz__";
  if (typeof category !== "string" || !category.trim() || category === "Contest" ||
      ["__proto__", "constructor", "prototype"].includes(category)) {
    throw error("Invalid category.");
  }
  const now = Date.now();
  const endsAt = contest ? contestEnd(settings, now) : null;
  let items;
  if (contest || configured) {
    const selected = contest ? settings.selectedQuestionIds : settings.selectedQuizQuestionIds;
    const count = contest ? settings.contestQuestionCount : settings.quizQuestionCount;
    const ids = [...new Set(selected.filter(isId))];
    const model = contest ? Problem : Question;
    const rows = await model.find({
      _id: { $in: ids }, ...(contest ? { status: "published" } : {}),
    }).select(contest ? "_id premiumModule" : "question category options answer section").lean();
    const byId = new Map(rows.map(row => [String(row._id), row]));
    items = ids.map(id => byId.get(id)).filter(Boolean).slice(0, count);
    if (contest) {
      for (const module of new Set(items.map(item => item.premiumModule).filter(Boolean))) {
        if (!await hasPremiumAccess(userId, module)) {
          throw error("Active " + module + " premium access is required for this contest.", 403);
        }
      }
    }
    // A student may reorder the assigned bank, never substitute easier questions.
    const first = items.findIndex(row => String(row._id) === firstId);
    if (first > 0) items.unshift(...items.splice(first, 1));
  } else {
    items = await Question.find({ category, section: { $ne: "contest" } })
      .sort({ createdAt: 1 }).lean();
  }
  if (!items.length) throw error("No questions are available for this attempt.", 409);
  const attempt = await LearningAttempt.create({
    userId, category: contest ? "Contest" : category,
    itemIds: items.map(item => String(item._id)),
    ...(contest ? { contestName: settings.contestName, contestKey: contestKey(settings), endsAt }
      : { keys: items.map(item => item.answer), choices: items.map(item => item.options) }),
    discardAt: new Date(now + 86400000),
  });
  return {
    id: String(attempt._id), endsAt,
    remainingSeconds: endsAt ? Math.max(0, Math.ceil((endsAt - Date.now()) / 1000)) : null,
    items: items.map(item => ({
      id: String(item._id),
      ...(!contest ? { question: item.question, options: item.options } : {}),
    })),
  };
}

async function ownedAttempt(userId, id, withKeys = false) {
  if (!isId(id)) throw error("Invalid attempt.");
  const query = LearningAttempt.findOne({ _id: id, userId });
  if (withKeys) query.select("+keys +choices");
  const attempt = await query.lean();
  if (!attempt) throw error("Attempt not found.", 404);
  if (!attempt.completedAt && attempt.discardAt <= new Date()) throw error("Attempt expired.", 410);
  return attempt;
}

export async function recordAnswer(userId, id, { itemId, choice }) {
  const attempt = await ownedAttempt(userId, id, true);
  const index = attempt.itemIds.indexOf(itemId);
  if (attempt.completedAt || attempt.contestKey || index < 0 ||
      typeof choice !== "string" || !attempt.choices[index].includes(choice)) throw error("Invalid quiz answer.");
  const previous = attempt.answers[index];
  if (previous?.choice === choice) return { correct: previous.correct };
  if (index !== attempt.answers.length) throw error("Answer already recorded or out of order.", 409);
  const correct = choice === attempt.keys[index];
  const result = await LearningAttempt.updateOne({
    _id: id, userId, completedAt: null, answers: { $size: index },
  }, { $push: { answers: { choice, correct } } });
  if (!result.modifiedCount) throw error("Another answer was already recorded.", 409);
  return { correct };
}

export async function checkContestSubmission(userId, id, problemId) {
  const attempt = await ownedAttempt(userId, id);
  if (!attempt.contestKey || attempt.completedAt || !attempt.itemIds.includes(String(problemId)) ||
      !(attempt.endsAt > new Date())) throw error("This contest submission is no longer eligible.", 409);
  return attempt._id;
}

export async function finishAttempt(userId, id) {
  const attempt = await ownedAttempt(userId, id);
  if (attempt.completedAt) return attempt;
  const now = new Date();
  let correctIds;
  if (attempt.contestKey) {
    const accepted = await Submission.distinct("problemId", {
      userId, contestAttemptId: attempt._id, status: "Accepted",
      problemId: { $in: attempt.itemIds },
      createdAt: { $gte: attempt.createdAt, $lte: new Date(Math.min(now, attempt.endsAt)) },
    });
    const solved = new Set(accepted.map(String));
    correctIds = attempt.itemIds.filter(id => solved.has(id));
    if (now < attempt.endsAt && correctIds.length !== attempt.itemIds.length) {
      throw error("The contest is still running.", 409);
    }
  } else {
    if (attempt.answers.length !== attempt.itemIds.length) throw error("Answer every question first.", 409);
    correctIds = attempt.itemIds.filter((_, index) => attempt.answers[index].correct);
  }
  const elapsedSeconds = Math.max(1, Math.ceil(
    (Math.min(now, attempt.endsAt || now) - attempt.createdAt) / 1000,
  ));
  // The attempt itself is the result. Only one concurrent finisher can publish it.
  const saved = await LearningAttempt.findOneAndUpdate(
    { _id: id, userId, completedAt: null },
    { $set: { completedAt: now, correctIds, score: correctIds.length, elapsedSeconds },
      $unset: { keys: 1, choices: 1, answers: 1, discardAt: 1 } },
    { new: true },
  ).lean();
  return saved || ownedAttempt(userId, id);
}

export function summarizeAttempts(attempts) {
  const categories = Object.create(null);
  const contestByName = Object.create(null);
  let totalCorrect = 0, totalAnswered = 0, completedQuizzes = 0, bestScore = 0;
  const solved = new Map();
  for (const row of attempts) {
    const count = row.itemIds.length;
    const bucket = categories[row.category] ??= { solved: 0, correct: 0, completed: 0, bestScore: 0 };
    if (!solved.has(row.category)) solved.set(row.category, new Set());
    for (const id of row.correctIds) solved.get(row.category).add(id);
    bucket.solved = solved.get(row.category).size;
    bucket.correct += row.score;
    bucket.completed++;
    bucket.bestScore = Math.max(bucket.bestScore, row.score);
    if (row.contestKey) {
      const entry = contestByName[row.contestName] ??= { attempts: 0, totalCorrect: 0,
        totalQuestions: 0, totalTimeSeconds: 0, bestScore: 0 };
      entry.attempts++;
      entry.totalCorrect += row.score;
      entry.totalQuestions += count;
      entry.totalTimeSeconds += row.elapsedSeconds;
      entry.bestScore = Math.max(entry.bestScore, row.score);
    } else {
      totalCorrect += row.score;
      totalAnswered += count;
      completedQuizzes++;
      bestScore = Math.max(bestScore, row.score);
    }
  }
  const accuracy = totalAnswered ? Math.round(totalCorrect * 100 / totalAnswered) : 0;
  return { categories, totalCorrect, totalAnswered, completedQuizzes, bestScore, accuracy, contestByName };
}

export function completedAttempts(userId) {
  return LearningAttempt.find({ userId, completedAt: { $ne: null } })
    .select("category contestName contestKey itemIds correctIds score elapsedSeconds completedAt")
    .sort({ completedAt: -1, _id: -1 }).lean();
}

export async function verifiedStats(userId) {
  return summarizeAttempts(await completedAttempts(userId));
}

export async function leaderboard(settings, admin = false, viewerId = null) {
  if (!admin && (!settings.showLeaderboardToUsers ||
      (settings.isScheduled && (!settings.endAt || new Date(settings.endAt) > new Date())))) return [];
  // Only the best verified run per student contributes to a published ranking.
  const order = { "best.score": -1, "best.elapsedSeconds": 1, "best.completedAt": 1, _id: 1 };
  const results = viewerId ? [
    // $documentNumber only accepts one sort key. Count rows through the
    // viewer's position using the same tie-breakers as the public board.
    { $setWindowFields: {
      sortBy: order,
      output: { rank: { $sum: 1, window: { documents: ["unbounded", "current"] } } },
    } },
    { $match: { _id: viewerId } },
    { $project: { _id: 0, rank: 1 } },
  ] : [
    { $sort: order },
    ...(!admin ? [{ $limit: 5 }] : []),
    { $project: { _id: 0, name: "$student.name", ...(admin ? { email: "$student.email" } : {}), totalCorrect: "$best.score",
      avgTimePerQuestion: { $divide: ["$best.elapsedSeconds", { $size: "$best.itemIds" }] } } },
  ];
  return LearningAttempt.aggregate([
    { $match: { contestKey: contestKey(settings), completedAt: { $ne: null } } },
    { $sort: { score: -1, elapsedSeconds: 1, completedAt: 1 } },
    { $group: { _id: "$userId", best: { $first: "$$ROOT" } } },
    { $lookup: { from: User.collection.name, localField: "_id", foreignField: "_id",
      pipeline: [{ $match: { blocked: { $ne: true } } }, { $project: { name: 1, ...(admin ? { email: 1 } : {}) } }], as: "student" } },
    { $unwind: "$student" },
    ...results,
  ]);
}
