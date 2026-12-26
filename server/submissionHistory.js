import { Submission, PracticeSubmission } from "./db.js";

const pageSize = 15;
const banks = { problem: Submission, practice: PracticeSubmission };

function metadata(row, source) {
  return {
    id: String(row._id), source, problemId: String(row.problemId),
    problemSlug: row.problemSlug || "", language: row.language,
    status: row.status, verdict: row.verdict || row.status,
    passedCount: row.passedCount, totalCount: row.totalCount,
    contest: Boolean(row.contestAttemptId), createdAt: row.createdAt,
    updatedAt: row.updatedAt, runtime: row.runtime || "", memory: row.memory || "",
    score: row.score ?? "",
  };
}

// Sort by time, ID and bank so concurrent submissions cannot shift older pages.
export async function submissionHistory(userId, params, problemId, bank) {
  const language = params.get("language");
  const status = params.get("status");
  const source = bank || params.get("source");
  const cursor = params.get("before");
  const parts = cursor?.match(/^(\d{1,15})-([a-f0-9]{24})-(problem|practice)$/);
  if ((language && !["cpp", "python", "java", "javascript", "html", "css"].includes(language)) ||
      (status && !["Accepted", "Failed"].includes(status)) ||
      (source && !Object.hasOwn(banks, source)) || (cursor && !parts)) {
    throw Object.assign(new Error("Invalid submission history filter."), { statusCode: 400 });
  }

  const pages = await Promise.all((source ? [source] : Object.keys(banks)).map(async name => {
    const filter = { userId };
    if (problemId) filter.problemId = problemId;
    if (language) filter.language = language;
    if (status) filter.status = status;
    if (parts) {
      const date = new Date(Number(parts[1]));
      filter.$or = [
        { createdAt: { $lt: date } },
        { createdAt: date, _id: { [name < parts[3] ? "$lte" : "$lt"]: parts[2] } },
      ];
    }
    const rows = await banks[name].find(filter)
      .select("problemId problemSlug language status verdict passedCount totalCount contestAttemptId createdAt updatedAt runtime memory score")
      .sort({ createdAt: -1, _id: -1 }).limit(pageSize + 1).lean();
    return rows.map(row => metadata(row, name));
  }));
  const sorted = pages.flat().sort((a, b) =>
    new Date(b.createdAt) - new Date(a.createdAt) ||
    b.id.localeCompare(a.id) || b.source.localeCompare(a.source));
  const items = sorted.slice(0, pageSize);
  const last = items.at(-1);
  const next = sorted.length > pageSize
    ? [Number(new Date(last.createdAt)), last.id, last.source].join("-") : null;
  return { account: String(userId), items, next };
}

export async function submissionDetail(userId, problemId, source, id) {
  const row = await banks[source].findOne({ _id: id, userId, problemId })
    .select("code language").lean();
  return row && { account: String(userId), code: row.code || "", language: row.language };
}
