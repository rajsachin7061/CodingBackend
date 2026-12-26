import { javaMilestone, verifyJavaCertificate } from "./javaCertificate.js";
import { randomInt, randomUUID, createHash } from "node:crypto";
import { AssessmentAttempt as Attempt, Language, Module, Question, Problem, PracticeQuestionData } from "./db.js";
import { getRequestEntitlementModules } from "./premiumAccess.js";
import { readRequestJson, validateCode } from "./requestInput.js";
import { loadExercises, summarizeExercises } from "./practiceProgress.js";
import { isSupportedCompilerLanguage } from "./compiler.js";

const banks = { mcq: Question, coding: Problem, practice: PracticeQuestionData };
const isFinal = unit => unit.moduleType === "final_assessment";
const requireThat = (ok, message, statusCode = 400) => {
  if (!ok) throw Object.assign(new Error(message), { statusCode });
};
const between = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const totalMarks = items => items.reduce((total, item) => total + item.marks, 0);
const shuffle = values => {
  for (let i = values.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [values[i], values[j]] = [values[j], values[i]];
  }
  return values;
};

export async function assessmentFields(body) {
  if (!body.moduleType || body.moduleType === "practice") return {};
  requireThat(isFinal(body), "Invalid module type.");
  requireThat((body.title === undefined || (typeof body.title === "string" && body.title.trim().length > 0 && body.title.length <= 180)) &&
    (body.description === undefined || (typeof body.description === "string" && body.description.length <= 4000)),
    "Provide an assessment title up to 180 characters and description up to 4,000 characters.");
  const a = body.assessment;
  requireThat(a && between(a.minutes, 1, 480) && between(a.passing, 1, 100) &&
    between(a.maxAttempts, 0, 1000) && ["draft", "published"].includes(a.status) &&
    Array.isArray(a.items) && a.items.length <= 100, "Check assessment rules and question count.");
  const rules = { minutes: a.minutes, passing: a.passing, maxAttempts: a.maxAttempts, status: a.status };
  for (const key of ["requirePrevious", "shuffleQuestions", "shuffleOptions", "certify"]) {
    requireThat(typeof a[key] === "boolean", "Invalid assessment setting.");
    rules[key] = a[key];
  }
  rules.recordActivity = a.recordActivity === true;
  const unique = new Set();
  rules.items = a.items.map(item => {
    requireThat(typeof item?.kind === "string" && Object.hasOwn(banks, item.kind) &&
      typeof item.id === "string" && /^[a-f0-9]{24}$/.test(item.id) && between(item.marks, 1, 1000),
    "Choose existing questions and assign 1 to 1,000 marks each.");
    const key = item.kind + item.id;
    requireThat(!unique.has(key), "Remove duplicate questions.");
    unique.add(key);
    return { kind: item.kind, id: item.id, marks: item.marks };
  });
  requireThat(rules.items.length || rules.status === "draft", "Add questions before publishing.");
  requireThat(rules.items.filter(i => i.kind !== "mcq").length <= 20, "Choose up to 20 coding problems.");
  const snapshot = await snapshotItems(rules);
  rules.premium = [...new Set(snapshot.map(item => item.premiumModule).filter(Boolean))];
  return { moduleType: body.moduleType, assessment: rules };
}

async function snapshotItems(rules) {
  const records = new Map();
  await Promise.all(Object.entries(banks).map(async ([kind, model]) => {
    const ids = rules.items.filter(item => item.kind === kind).map(item => item.id);
    if (!ids.length) return;
    const rows = await model.find({ _id: { $in: ids }, ...(kind === "mcq" ? {} : { status: "published" }) })
      .select(kind === "mcq" ? "question answer options" :
        "title description inputFormat outputFormat constraints programmingLanguage starterCode sampleTestCases hiddenTestCases premiumModule").lean();
    for (const row of rows) records.set(kind + row._id, row);
  }));
  const items = rules.items.map(({ kind, id, marks }) => {
    const row = records.get(kind + id);
    requireThat(row, "A selected question is missing or unpublished. Refresh the selection.", 409);
    if (kind === "mcq") {
      const options = [...row.options];
      requireThat(options.length > 1 && new Set(options).size === options.length && options.includes(row.answer),
        "An MCQ needs distinct options and a valid answer.");
      return { kind, id, marks, answer: row.answer, display: { question: row.question,
        options: rules.shuffleOptions ? shuffle(options) : options } };
    }
    const { title, description, inputFormat, outputFormat, constraints, programmingLanguage,
      starterCode, sampleTestCases = [], hiddenTestCases, premiumModule } = row;
    requireThat(hiddenTestCases?.length, "Every coding problem needs hidden verification tests.");
    return { kind, id, marks, premiumModule, tests: hiddenTestCases, display: {
      title, description, inputFormat, outputFormat, constraints, programmingLanguage, starterCode,
      sampleTestCases, hiddenTestCaseCount: hiddenTestCases.length,
    } };
  });
  requireThat(Buffer.byteLength(JSON.stringify(items)) < 4_000_000, "Assessment content is too large. Select fewer questions.");
  return rules.shuffleQuestions ? shuffle(items) : items;
}

export function scoreAttempt(attempt) {
  const { items, responses, submissions, rules } = attempt;
  let mcq = 0, coding = 0, mcqTotal = 0, codingTotal = 0;
  items.forEach((item, index) => {
    if (item.kind === "mcq") {
      mcqTotal += item.marks;
      if (item.display.options[responses[index]?.choice] === item.answer) mcq += item.marks;
    } else {
      codingTotal += item.marks;
      if (submissions?.[index]?.accepted) coding += item.marks;
    }
  });
  const total = mcqTotal + codingTotal;
  const earned = mcq + coding;
  return { mcq, coding, mcqTotal, codingTotal, earned, total,
    percentage: Math.round(10000 * earned / total) / 100,
    passed: earned * 100 >= rules.passing * total };
}

// Conditional update serializes a final result with concurrent saves and submissions.
// Only an explicitly submitted, server-verified program earns points.
export async function finishAttempt(attempt) {
  while (attempt.active) {
    const result = scoreAttempt(attempt);
    const completedAt = new Date(Math.min(Date.now(), +attempt.expiresAt));
    const award = result.passed && attempt.rules.certify ? { certificateId: randomUUID() } : {};
    const updated = await Attempt.findOneAndUpdate(
      { _id: attempt._id, active: true, revision: attempt.revision, __v: attempt.__v },
      { $set: { active: false, completedAt, result, ...award } }, { new: true }).lean();
    if (updated) return updated;
    attempt = await Attempt.findById(attempt._id).lean();
  }
  return attempt;
}

export async function expireAttempts(filter = {}) {
  const expired = Attempt.find({ ...filter, active: true, expiresAt: { $lte: new Date() } })
    .sort({ expiresAt: 1 }).lean().cursor({ batchSize: 10 });
  for await (const row of expired) await finishAttempt(row);
}

export function startAssessmentScheduler() {
  let timer;
  async function tick() {
    try { await expireAttempts(); }
    catch { console.error("Assessment expiry check failed. Retrying."); }
    finally { timer = setTimeout(tick, 10000).unref(); }
  }
  void tick();
  return () => clearTimeout(timer);
}

function eligibility(unit, last, previousDone, userId, permissions) {
  const rules = last?.active || last?.result?.passed ? last.rules : unit.assessment;
  const remaining = rules.maxAttempts ? Math.max(0, rules.maxAttempts - (last?.number || 0)) : null;
  let reason = "";
  if (!userId) reason = "Sign in to start.";
  else if (!last?.active && rules.requirePrevious && !previousDone) reason = "Complete all earlier modules first.";
  else if (rules.premium?.some(key => !permissions.includes(key))) reason = "Premium access required.";
  const status = last?.result?.passed ? "passed" : reason ? "locked" : last?.active ? "in-progress"
    : remaining === 0 ? "exhausted" : last ? "failed" : "unlocked";
  return { status, reason, remaining, minutes: rules.minutes, passing: rules.passing,
    recordActivity: rules.recordActivity, count: rules.items.length, marks: totalMarks(rules.items), attemptId: last?._id,
    certificateId: last?.revoked ? undefined : last?.certificateId, certify: rules.certify };
}

// A saved pass or an active attempt remains visible after unpublishing.
export async function visibleAssessments(units, userId) {
  const finals = units.filter(isFinal);
  const latest = new Map();
  if (!finals.length) return latest;
  if (userId) {
    await expireAttempts({ userId });
    const rows = await Attempt.aggregate([
      { $match: { userId, moduleId: { $in: finals.map(u => u._id) } } },
      { $sort: { moduleId: 1, number: -1 } },
      { $project: { moduleId: 1, number: 1, active: 1, rules: 1, result: 1,
        certificateId: 1, revoked: 1, title: 1 } },
      { $group: { _id: "$moduleId", latest: { $first: "$$ROOT" } } },
      { $replaceRoot: { newRoot: "$latest" } },
    ]);
    for (const row of rows) latest.set(String(row.moduleId), row);
  }
  for (const unit of finals) {
    const id = String(unit._id);
    const last = latest.get(id);
    if (unit.assessment.status === "published" || last?.active || last?.result?.passed) {
      latest.set(id, last || null);
    } else latest.delete(id);
  }
  return latest;
}

export async function assessmentStates(units, groups, userId, permissions) {
  return pathAssessmentStates(units, groups, userId, permissions, await visibleAssessments(units, userId));
}

// Profile cards share one attempt query, but prerequisites restart for each path.
export function pathAssessmentStates(units, groups, userId, permissions, latest) {
  const states = new Map();
  if (!latest.size) return states;
  let previousDone = true;
  for (const unit of units) {
    const id = String(unit._id);
    if (!isFinal(unit)) {
      const exercises = groups.get(id);
      if (exercises?.length && !summarizeExercises(exercises).completed) previousDone = false;
      continue;
    }
    const last = latest.get(id);
    if (!latest.has(id)) continue;
    const state = eligibility(unit, last, previousDone, userId, permissions);
    if (last?.active || last?.result?.passed) state.title = last.title;
    states.set(id, state);
    if (state.status !== "passed") previousDone = false;
  }
  return states;
}

async function start(moduleId, identity, permissions, previousId) {
  const { userId, user } = identity;
  await expireAttempts({ userId });
  const active = await Attempt.findOne({ userId, active: true }).lean();
  if (active) {
    requireThat(String(active.moduleId) === moduleId, "Finish your other assessment first.", 409);
    return active;
  }
  const unit = await Module.findById(moduleId).lean();
  requireThat(unit && isFinal(unit) && unit.assessment.status === "published", "Assessment unavailable.", 404);
  const language = await Language.findById(unit.languageId).lean();
  requireThat(language, "Path unavailable.", 404);
  const units = await Module.find({ languageId: language._id }).sort({ order: 1, title: 1 }).lean();
  const groups = await loadExercises(units.map(row => row._id), userId);
  const state = (await assessmentStates(units, groups, userId, permissions)).get(moduleId);
  const currentUnit = units.find(row => String(row._id) === moduleId);
  requireThat(currentUnit?.assessment?.status === "published" &&
    +currentUnit.updatedAt === +unit.updatedAt, "The assessment changed. Refresh the path.", 409);
  if (state?.status === "in-progress") {
    const winner = await Attempt.findOne({ userId, moduleId, active: true }).lean();
    requireThat(winner, "Refresh your learning path.", 409);
    return winner;
  }
  requireThat(state && ["unlocked", "failed"].includes(state.status), state?.reason || "Assessment unavailable.", 403);
  requireThat(String(state.attemptId || "") === (previousId || ""), "Refresh your learning path.", 409);
  const { assessment: rules } = unit;
  const items = await snapshotItems(rules);
  const premium = [...new Set(items.map(item => item.premiumModule).filter(Boolean))];
  requireThat(premium.every(key => permissions.includes(key)), "Premium access required.", 403);
  const last = state.attemptId && await Attempt.findById(state.attemptId).select("number").lean();
  const startedAt = new Date();
  try {
    return (await Attempt.create({ userId, moduleId, number: (last?.number || 0) + 1,
      title: unit.title, path: language.name, slug: language.slug, student: user.name,
      rules: { ...rules, premium }, items, startedAt, expiresAt: new Date(+startedAt + rules.minutes * 60000),
      responses: items.map(() => ({})) })).toObject();
  } catch (error) {
    if (error.code !== 11000) throw error;
    const winner = await Attempt.findOne({ userId, moduleId, active: true }).lean();
    requireThat(winner, "Refresh the assessment status.", 409);
    return winner;
  }
}

export function publicAttempt(row) {
  const { _id, number, moduleId, title, student, path, slug, expiresAt, active, completedAt, result } = row;
  const base = { id: _id, number, moduleId, title, student, path, slug, expiresAt, active, completedAt,
    passing: row.rules.passing, serverTime: Date.now() };
  if (!active) return { ...base, result, certificateId: row.revoked ? undefined : row.certificateId };
  return { ...base, revision: row.revision, responses: row.responses, saveId: row.saveId,
    recordActivity: row.rules.recordActivity, integrity: row.rules.recordActivity ? row.integrity : undefined,
    items: row.items.map(({ kind, marks, display }, index) => ({
      ...display, kind, marks, submitted: !!row.submissions?.[index]?.accepted,
    })) };
}

export function validateResponses(items, responses) {
  requireThat(Array.isArray(responses) && responses.length === items.length, "Invalid responses.");
  return items.map((item, index) => {
    const source = responses[index];
    requireThat(source && typeof source === "object", "Invalid response.");
    const value = { visited: source.visited === true, review: source.review === true };
    if (item.kind === "mcq") {
      if (source.choice != null) {
        requireThat(between(source.choice, 0, item.display.options.length - 1), "Invalid option.");
        value.choice = source.choice;
      }
    } else {
      if (source.language) {
        requireThat(typeof source.language === "string" && isSupportedCompilerLanguage(source.language), "Invalid language.");
        value.language = source.language;
      }
      value.drafts = {};
      for (const [key, draft] of Object.entries(source.drafts || {})) {
        requireThat(isSupportedCompilerLanguage(key) && typeof draft?.code === "string" &&
          typeof draft.stdin === "string" && draft.code.length <= 20000 && draft.stdin.length <= 5000,
          "Invalid or oversized draft.");
        value.drafts[key] = { code: draft.code, stdin: draft.stdin };
      }
    }
    return value;
  });
}

async function coding(row, action, body, judgeTest) {
  validateCode(body);
  const { index, language, code } = body;
  requireThat(between(index, 0, row.items.length - 1) && row.items[index].tests?.length &&
    isSupportedCompilerLanguage(language) && code?.trim() && code.length <= 20000, "Invalid coding submission.");
  const digest = createHash("sha256").update(JSON.stringify([language, code])).digest("hex");
  const filter = { _id: row._id, active: true, expiresAt: { $gt: new Date() } };
  if (action === "submit-solution") {
    // Bind the explicit submission to a completed judge run on this exact snapshot.
    if (row.submissions?.[index]?.digest === digest) return { message: "Already accepted." };
    const submitted = await Attempt.findOneAndUpdate({ ...filter,
      ["evaluations." + index + ".digest"]: digest, ["evaluations." + index + ".accepted"]: true },
      { $inc: { __v: 1 }, $set: { ["submissions." + index]: { code, language, digest, accepted: true, submittedAt: new Date() } } });
    requireThat(submitted, "Run and pass all tests with this code before submitting.", 409);
    return { message: "Accepted for assessment marks." };
  }
  const tests = row.items[index].tests;
  let passedCount = 0;
  let verdict;
  for (const test of tests) {
    requireThat(+row.expiresAt > Date.now(), "Time expired.", 409);
    verdict = await judgeTest(language, code, test);
    if (verdict !== "Accepted") break;
    passedCount++;
  }
  const allPassed = passedCount === tests.length;
  const evaluation = { accepted: allPassed, digest, language, verdict, passedCount, evaluatedAt: new Date() };
  const saved = await Attempt.updateOne({ ...filter, expiresAt: { $gt: new Date() } },
    { $set: { ["evaluations." + index]: evaluation } });
  requireThat(saved.matchedCount, "Attempt closed.", 409);
  return { type: "complete", passedCount, totalCount: tests.length, allPassed };
}

const certificate = row => ({
  id: row.certificateId, student: row.student, path: row.path, title: row.title,
  completedAt: row.completedAt, percentage: row.result.percentage,
});

async function bank() {
  const groups = await Promise.all(Object.entries(banks).map(async ([kind, model]) => {
    const rows = await model.find(kind === "mcq" ? {} : { status: "published", "hiddenTestCases.0": { $exists: true } })
      .select("category question title tags programmingLanguage difficulty premiumModule").lean();
    return rows.map(row => ({ kind, id: String(row._id), title: row.question || row.title,
      topics: row.category ? [row.category] : row.tags || [], language: row.programmingLanguage || row.category || "",
      difficulty: row.difficulty || "", premium: row.premiumModule || "" }));
  }));
  return groups.flat();
}

export async function handleAssessment(request, response, path, sendJson, judgeTest) {
  const route = path.match(/^\/api\/assessments\/([a-f0-9]{24})(?:\/(clock|start|save|finish|verify-solution|submit-solution))?$/);
  const admin = path.match(/^\/api\/admin\/assessments\/(bank|[a-f0-9]{24})(\/certificate)?$/);
  const verify = path.match(/^\/api\/certificates\/([a-f0-9-]{36})$/);
  if (!route && !admin && !verify && path !== "/api/certificates") return false;
  const send = data => { sendJson(response, 200, data); return true; };
  const get = request.method === "GET";
  if (verify && get) {
    const found = await Attempt.findOne({ certificateId: verify[1], revoked: { $ne: true }, "result.passed": true }).lean();
    const award = found ? certificate(found) : await verifyJavaCertificate(verify[1]);
    requireThat(award, "Certificate not found or revoked.", 404);
    return send(award);
  }
  const { identity, modules } = await getRequestEntitlementModules(request);
  if (admin) {
    requireThat(identity?.role === "admin", "Administrator access required.", 403);
    if (get && admin[1] === "bank") return send({ items: await bank() });
    if (admin[2] && request.method === "PUT") {
      const { revoked } = await readRequestJson(request);
      requireThat(typeof revoked === "boolean", "Invalid certificate state.");
      const changed = await Attempt.updateOne({ _id: admin[1], certificateId: { $exists: true } }, { $set: { revoked } });
      requireThat(changed.matchedCount, "Certificate not found.", 404);
      return send({ revoked });
    }
    requireThat(get, "Method unavailable.", 405);
    await expireAttempts({ moduleId: admin[1] });
    const rows = await Attempt.find({ moduleId: admin[1] }).sort({ startedAt: -1 })
      .select("student number startedAt completedAt active result certificateId revoked integrity").lean();
    return send({ items: rows });
  }
  requireThat(identity?.role === "user", "Sign in as a student.", 401);
  const { userId } = identity;
  if (get && path === "/api/certificates") {
    await expireAttempts({ userId });
    const rows = await Attempt.find({ userId, certificateId: { $exists: true }, revoked: { $ne: true } })
      .select("certificateId student path title completedAt result").sort({ completedAt: -1 }).lean();
    const { award, ...java } = await javaMilestone(identity.user);
    const items = rows.map(certificate);
    if (award) items.push(award);
    return send({ items, java });
  }
  requireThat(route && (route[2] && route[2] !== "clock" ? request.method === "POST" : get), "Method unavailable.", 405);
  const [, id, action] = route;
  const body = get ? {} : await readRequestJson(request, action === "save" ? 4_000_000 : 256000);
  const row = action === "start" ? await start(id, identity, modules, body.previousId) :
    await Attempt.findOne({ _id: id, userId }).lean();
  requireThat(row, "Attempt not found.", 404);
  if (row.active && +row.expiresAt > Date.now()) {
    requireThat(row.rules.premium.every(key => modules.includes(key)), "Premium access required.", 403);
  }
  if (!row.active || +row.expiresAt <= Date.now() || action === "finish") {
    requireThat(get || action === "finish", "Attempt closed.", 409);
    const closed = await finishAttempt(row);
    return send(publicAttempt(closed));
  }
  if (action === "clock") return send({ active: true, expiresAt: row.expiresAt, serverTime: Date.now() });
  if (get || action === "start") return send(publicAttempt(row));
  if (action === "save") {
    requireThat(Number.isSafeInteger(body.revision), "Invalid revision.");
    const saveId = body.saveId;
    requireThat(saveId === undefined || (typeof saveId === "string" && /^[a-f0-9-]{36}$/.test(saveId)), "Invalid save ID.");
    if (saveId && row.saveId === saveId && row.revision === body.revision + 1) {
      return send({ revision: row.revision, serverTime: Date.now() });
    }
    const responses = validateResponses(row.items, body.responses);
    const update = { responses, saveId: saveId || null };
    if (row.rules.recordActivity && body.integrity) {
      const { hidden, exits } = body.integrity;
      requireThat(between(hidden, 0, 100000) && between(exits, 0, 100000), "Invalid activity counts.");
      update.integrity = { hidden, exits };
    }
    const changed = await Attempt.updateOne({ _id: row._id, userId, revision: body.revision,
      active: true, expiresAt: { $gt: new Date() } },
      { $set: update, $inc: { revision: 1 } });
    requireThat(changed.matchedCount, "Attempt changed. Reload before continuing.", 409);
    return send({ revision: body.revision + 1, serverTime: Date.now() });
  }
  return send(await coding(row, action, body, judgeTest));
}
