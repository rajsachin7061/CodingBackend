import { DailyChallenge, Problem, Submission } from "./db.js";
import { getActiveEntitlements } from "./premiumAccess.js";
import { dayKey } from "./learningDate.js";

export const levels = ["Easy", "Medium", "Hard"];

export function targetLevel(solved, byId) {
  let advanced = 0;
  for (const id of solved) {
    if (["Medium", "Hard"].includes(byId.get(id)?.difficulty)) advanced++;
  }
  return advanced >= 5 ? 2 : solved.size >= 5 ? 1 : 0;
}

// The catalogue contains only published, accessible problems with verification tests.
// Accepted rows are newest first. Repeated submissions never advance the skill level.
export function chooseChallenge(catalogue, accepted, previous) {
  const solved = new Set(accepted.map(row => String(row.problemId)));
  const byId = new Map(catalogue.map(problem => [String(problem._id), problem]));
  const history = [...solved].map(id => byId.get(id)).filter(Boolean);
  const level = targetLevel(solved, byId);
  const focus = history[0]?.tags?.[0];
  const recency = new Map();
  previous.forEach((row, i) => {
    const id = String(row.problemId);
    if (!recency.has(id)) recency.set(id, 7 - i);
  });
  let best = null;
  let bestScore = -Infinity;
  for (const item of catalogue) {
    const id = String(item._id);
    if (solved.has(id)) continue;
    const distance = Math.abs(levels.indexOf(item.difficulty) - level);
    const related = focus && item.tags?.includes(focus);
    // Prefer fresh problems, but avoid jumping from Easy to Hard just for variety.
    const penalty = recency.has(id) ? 10 + recency.get(id) : 0;
    const score = -(distance === 2 ? 25 : distance * 6) - penalty + (related ? 1 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = { problemId: item._id, topic: related ? focus : item.tags?.[0] || "" };
    }
  }
  return best;
}

export async function dailyChallenge(userId, date, context = {}) {
  const key = { userId, date };
  const [saved, modules] = await Promise.all([
    DailyChallenge.findOne(key).lean(),
    context.modules ?? getActiveEntitlements(userId).then(rows => rows.map(row => row.module)),
  ]);
  const eligible = {
    status: "published", premiumModule: { $in: ["", null, ...modules] },
    "hiddenTestCases.0": { $exists: true },
  };
  let assignment = saved;
  let accepted = context.accepted;
  if (!assignment) {
    const [catalogue, previous, history] = await Promise.all([
      context.catalogue ?? Problem.find(eligible).select("_id difficulty tags").sort({ _id: 1 }).lean(),
      DailyChallenge.find({ userId, date: { $lt: date } }).sort({ date: -1 })
        .limit(7).select("problemId").lean(),
      accepted ?? Submission.find({ userId, status: "Accepted" })
        .sort({ createdAt: -1, _id: -1 }).select("problemId createdAt").lean(),
    ]);
    accepted = history;
    const pick = chooseChallenge(catalogue, history, previous);
    if (!pick) return null;
    // Both the morning job and a dashboard request can be the first reader.
    try {
      assignment = await DailyChallenge.findOneAndUpdate(key, { $setOnInsert: { ...key, ...pick } },
        { upsert: true, new: true }).lean();
    } catch (error) {
      if (error.code !== 11000) throw error;
      assignment = await DailyChallenge.findOne(key).lean();
      if (!assignment) throw error;
    }
  }
  // Recheck publication and current access before revealing any problem metadata.
  const problem = await Problem.findOne({ ...eligible, _id: assignment.problemId })
    .select("title difficulty tags").lean();
  if (!problem) return null;
  const id = String(problem._id);
  const start = new Date(date + "T00:00:00+05:30");
  const completed = accepted
    ? accepted.some(row => String(row.problemId) === id && dayKey(row.createdAt) === date)
    : Boolean(await Submission.exists({ userId, problemId: problem._id, status: "Accepted",
        createdAt: { $gte: start, $lt: new Date(+start + 86400000) } }));
  return { date, id, title: problem.title, difficulty: problem.difficulty,
    topic: problem.tags?.includes(assignment.topic) ? assignment.topic : problem.tags?.[0] || "",
    completed };
}
