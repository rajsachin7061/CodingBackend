import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { browserHeaders, mockDatabase } from "./mockDatabase.js";
import { PremiumTrial } from "../server/db.js";
import { handleApiRequest } from "../server/apiHandler.js";
import { roadmapDetails, summarizeExercises } from "../server/practiceProgress.js";
import { PracticeQuestion, PracticeSubmission, DailyChallenge, LearningAttempt, Question, ContestSettings, AuthSession, User, Problem, Submission, PracticeQuestionData, Entitlement, Workspace, Module, Language } from "../server/db.js";

const alice = { _id: "a".repeat(24), name: "Alice", email: "alice@example.org", stats: {} };
const bob = { _id: "b".repeat(24), name: "Bob", email: "bob@example.org" };
const problem = { _id: "c".repeat(24), slug: "sample", solution: "solution",
  hiddenTestCases: [{ input: "1", output: "42" }] };
const claims = { userId: bob._id, userEmail: bob.email, username: bob.name };
const token = "t".repeat(43);

function query(value) {
  return { lean: async () => value, select() { return this; },
    sort() { return this; }, limit() { return this; } };
}

function setup(t, session = { role: "user", userId: alice._id }) {
  mockDatabase(t);
  t.mock.method(PremiumTrial, "findById", () => query(null));
  t.mock.method(AuthSession, "findOne", filter => {
    assert.ok(filter.expiresAt.$gt instanceof Date);
    assert.notEqual(filter.tokenHash, token);
    return query(session);
  });
  t.mock.method(User, "findById", async id => id === alice._id ? alice : null);
  t.mock.method(LearningAttempt, "find", () => query([]));
  t.mock.method(Problem, "findOne", () => query(problem));
  t.mock.method(Problem, "find", () => query([]));
}

async function request(method, url, body = {}, signedIn = true, role = "user") {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  Object.assign(req, { url, method, headers: browserHeaders(role, signedIn ? token : null) });
  const res = { setHeader() {}, writeHead(status) { this.status = status; }, end(json) { this.data = JSON.parse(json); } };
  await handleApiRequest(req, res);
  return res;
}

test("private endpoints reject missing, expired and administrator sessions", async t => {
  setup(t, null);
  const endpoints = [
    ["POST", "/api/learning/attempts"],
    ["POST", "/api/learning/attempts/" + alice._id + "/answer"],
    ["POST", "/api/learning/attempts/" + alice._id + "/finish"],
    ["GET", "/api/learning/submissions"],
    ["GET", "/api/problems/sample/submissions/" + alice._id],
    ["GET", "/api/learning/paths"],
    ["GET", "/api/learning/analytics"],
    ["GET", "/api/learning/experience"],
    ["GET", "/api/learning/activity"], ["GET", "/api/learning/leaderboard"], ["GET", "/api/learning/dashboard"], ["GET", "/api/learning/resume"],
    ["POST", "/api/learning/workspace/compiler/editor"],
    ["GET", "/api/profile"], ["GET", "/api/users/profile-summary"],
    ["GET", "/api/practice-question-data/sample/submissions"],
    ["POST", "/api/practice-question-data/sample/submit-solution"],
    ["GET", "/api/problems/sample/submissions"],
    ["POST", "/api/problems/sample/submit-solution"],
    ["POST", "/api/problems/sample/unlock-solution"],
    ["POST", "/api/practice-question-data/sample/unlock-solution"],
  ];
  for (const [method, path] of endpoints) {
    assert.equal((await request(method, path, claims, false)).status, 401);
    assert.equal((await request(method, path, claims)).status, 401);
  }
  AuthSession.findOne.mock.mockImplementation(() => query({ role: "admin" }));
  for (const [method, path] of endpoints) {
    assert.equal((await request(method, path, claims, true, "admin")).status, 403);
  }
});

test("managed Run, Verify and Submit reserve each execution and never grade provider errors", async t => {
  setup(t);
  Object.assign(process.env, { COMPILER_PROVIDER: "onlinecompiler", ONLINECOMPILER_API_KEY: "mock-managed.key" });
  const create = t.mock.method(Submission, "create", async row => ({ ...row, _id: "sample" }));
  const body = { language: "python", code: "print(42)" };
  const submit = "/api/problems/sample/submit-solution";
  const verify = "/api/problems/sample/verify-solution";
  let failure;
  const inputs = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/runtimes")) return Response.json([{ language: "python", version: "3.14" }]);
    inputs.push(JSON.parse(options.body));
    if (failure) return new Response("sensitive", { status: failure, headers: { "Retry-After": "7" } });
    return Response.json({ run: { code: 0, stdout: "42", stderr: "" } });
  });
  assert.equal((await request("POST", "/api/compile", { ...body, stdin: "custom" })).data.stdout, "42");
  assert.equal((await request("POST", verify, body)).data.allPassed, true);
  for (failure of [401, 429, 503]) {
    const result = await request("POST", submit, body);
    assert.equal(result.status, failure === 429 ? 429 : 503);
    if (failure === 429) assert.equal(result.data.retryAfterSeconds, 7);
    assert.doesNotMatch(JSON.stringify(result.data), /mock-managed|sensitive/);
  }
  assert.equal(create.mock.callCount(), 0);
  failure = null;
  assert.equal((await request("POST", submit, body)).status, 201);
  assert.equal(create.mock.callCount(), 1);
  assert.deepEqual(inputs.map(row => row.stdin), ["custom", "1", "1", "1", "1", "1"]);
  assert.ok(inputs.every(row => !("output" in row) && !("userId" in row)));
});

test("accepted submissions are assigned to the authenticated student only", async t => {
  setup(t);
  Object.assign(process.env, { COMPILER_PROVIDER: "piston",
    PISTON_API_URL: "https://runner.invalid", PISTON_API_TOKEN: "1".repeat(64) });
  t.mock.method(globalThis, "fetch", async url => Response.json(url.endsWith("/runtimes")
    ? [{ language: "python", version: "3" }] : { run: { code: 0, stdout: "42" } }));
  const create = t.mock.method(Submission, "create", async row => ({ ...row, _id: "sample" }));
  const response = await request("POST", "/api/problems/sample/submit-solution",
    { ...claims, code: "print(42)", language: "python" });
  assert.equal(response.status, 201);
  const [row] = create.mock.calls[0].arguments;
  assert.equal(row.userId, alice._id);
  assert.equal(row.username, alice.name);
  assert.equal(Object.hasOwn(row, "userEmail"), false);
  assert.ok(Submission.schema.path("userId").options.immutable);
  assert.ok(Submission.schema.path("userId").isRequired);
});

test("history and both profile routes exclude legacy and other users' rows", async t => {
  setup(t);
  const find = t.mock.method(Submission, "find", () => query([]));
  const history = await request("GET", "/api/problems/sample/submissions?userEmail=" + bob.email);
  assert.equal(history.status, 200);
  assert.deepEqual(find.mock.calls[0].arguments[0], { userId: alice._id, problemId: problem._id });
  for (const path of ["/api/profile", "/api/users/profile-summary"]) {
    const result = await request("GET", path + "?email=" + bob.email);
    assert.equal(result.status, 200);
    assert.equal(result.data.user.id, alice._id);
    assert.deepEqual(result.data.stats.difficultyCounts, { easy: 0, medium: 0, hard: 0, unrated: 0 });
    assert.deepEqual(find.mock.calls.at(-1).arguments[0], { userId: alice._id, status: "Accepted" });
  }
});

test("profile difficulty covers all unique solves including older and unrated problems", async t => {
  setup(t);
  const problems = [...Array(8).fill("Easy"), " Medium ", "HARD", "Unknown"]
    .map((difficulty, i) => ({ _id: String(i + 1).padStart(24, "0"), difficulty }));
  Problem.find.mock.mockImplementation(() => query(problems));
  const rows = [...problems, problems[0], { _id: "d".repeat(24) }].map(({ _id }, i) => ({
    problemId: _id, status: "Accepted", createdAt: new Date(2026, 0, 20 - i),
  }));
  t.mock.method(Submission, "find", () => query(rows));
  for (const path of ["/api/profile", "/api/users/profile-summary"]) {
    const { data, status } = await request("GET", path);
    assert.equal(status, 200);
    assert.equal(data.recentSolved.length, 8);
    assert.equal(data.stats.totalSolved, 12);
    assert.deepEqual(data.stats.difficultyCounts, { easy: 8, medium: 1, hard: 1, unrated: 2 });
  }
});

test("unlock charges the session account and requires its own qualifying solves", async t => {
  setup(t);
  const find = t.mock.method(Submission, "find", () => query([]));
  const write = t.mock.method(User, "findOneAndUpdate", () =>
    query({ stats: { solutionCreditsUsed: 1 } }));
  const path = "/api/problems/sample/unlock-solution";
  assert.equal((await request("POST", path, claims)).status, 402);
  assert.equal(write.mock.callCount(), 0);
  find.mock.mockImplementation(() => query([1,2,3].map(problemId => ({ problemId }))));
  assert.equal((await request("POST", path, claims)).status, 200);
  assert.deepEqual(find.mock.calls.at(-1).arguments[0], { userId: alice._id, status: "Accepted" });
  assert.equal(write.mock.calls[0].arguments[0]._id, alice._id);
  t.mock.method(PracticeQuestionData, "findOne", async () => ({ ...problem, premiumModule: "PRACTICE" }));
  t.mock.method(Entitlement, "find", () => query([]));
  assert.equal((await request("POST", "/api/practice-question-data/sample/unlock-solution", claims)).status, 403);
  assert.equal(write.mock.callCount(), 1);
});

test("profile saves cannot overwrite credit counters or unlocked solutions", async t => {
  setup(t);
  t.mock.method(Submission, "find", () => query([]));
  const save = t.mock.method(User, "findByIdAndUpdate", async () => alice);
  const body = { stats: { completedQuizzes: 2, unlockedSolutions: ["fake"], solutionCreditsUsed: 0 } };
  const response = await request("PATCH", "/api/users/" + alice._id, body);
  assert.equal(response.status, 400);
  assert.equal(save.mock.callCount(), 0);
  const mixed = await request("PATCH", "/api/users/" + alice._id, { ...body, name: "Alice" });
  assert.equal(mixed.status, 200);
  assert.deepEqual(save.mock.calls[0].arguments[1], { $set: { name: "Alice" } });
  assert.equal((await request("PATCH", "/api/users/" + bob._id, body)).status, 403);
  assert.equal(save.mock.callCount(), 1);
});

test("answer keys are restricted to admin sessions and rankings are private until published", async t => {
  setup(t);
  const rows = [{ _id: problem._id, question: "Choose", options: ["A", "B"], answer: "B" }];
  t.mock.method(Question, "find", () => ({ sort: async () => rows }));
  for (const signedIn of [false, true]) {
    const result = await request("GET", "/api/questions", {}, signedIn);
    assert.equal(result.status, 200);
    assert.equal(Object.hasOwn(result.data[0], "answer"), false);
  }
  assert.equal((await request("GET", "/api/admin/learning/leaderboard")).status, 403);
  AuthSession.findOne.mock.mockImplementation(() => query({ role: "admin" }));
  const admin = await request("GET", "/api/questions", {}, true, "admin");
  assert.equal(admin.data[0].answer, "B");
});

test("finish returns verified profile totals and ignores browser-supplied scores and IDs", async t => {
  setup(t);
  const row = { _id: problem._id, category: "Java", itemIds: ["one","two"],
    correctIds: ["one"], completedAt: new Date(), score: 1, elapsedSeconds: 17 };
  const lookup = t.mock.method(LearningAttempt, "findOne", () => query(row));
  LearningAttempt.find.mock.mockImplementation(() => query([row]));
  t.mock.method(Submission, "find", () => query([]));
  const result = await request("POST", "/api/learning/attempts/" + problem._id + "/finish",
    { userId: bob._id, score: 100, totalQuestions: 100, elapsedSeconds: 1 });
  assert.equal(result.status, 200);
  assert.equal(lookup.mock.calls[0].arguments[0].userId, alice._id);
  assert.equal(result.data.user.stats.accuracy, 50);
  assert.equal(result.data.user.stats.categories.Java.solved, 1);
  assert.equal(result.data.user.stats.totalSolved, 0);
  assert.equal(result.data.elapsedSeconds, 17);
  assert.equal(result.data.score, 1);
  assert.equal(result.data.totalQuestions, 2);
});

test("starting an attempt uses the verified account and hides its grading snapshot", async t => {
  setup(t);
  t.mock.method(ContestSettings, "findOne", async () => ({}));
  t.mock.method(Question, "find", () => query([
    { _id: problem._id, question: "Choose", options: ["A","B"], answer: "A" },
  ]));
  const create = t.mock.method(LearningAttempt, "create", async data => ({ ...data, _id: problem._id }));
  const response = await request("POST", "/api/learning/attempts", { ...claims, category: "Java" });
  assert.equal(response.status, 201);
  assert.equal(create.mock.calls[0].arguments[0].userId, alice._id);
  assert.deepEqual(response.data.items, [{ id: problem._id, question: "Choose", options: ["A","B"] }]);
  assert.equal(Object.hasOwn(response.data, "keys"), false);
});

test("mentor ignores claimed plan, denies paid modes and uses verified trial access", async t => {
  setup(t);
  t.mock.method(Entitlement, "find", () => query([]));
  const original = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "mock";
  t.after(() => {
    if (original === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = original;
  });
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({
    candidates: [{ content: { parts: [{ text: "What size is the input?" }] } }],
  }));
  const body = { problemId: "sample", premium: true, mode: "interview", messages: [{ role: "user", content: "Ask me" }] };
  const ask = () => request("POST", "/api/ai/problem-help", body);
  assert.equal((await ask()).status, 403);
  assert.equal(fetch.mock.callCount(), 0);
  PremiumTrial.findById.mock.mockImplementation(() => query({ startedAt: new Date(0), expiresAt: new Date(Date.now() + 60000) }));
  assert.equal((await ask()).status, 200);
  const sent = fetch.mock.calls[0].arguments[1].body;
  assert.match(sent, /mock coding interview/);
  assert.doesNotMatch(sent, /hiddenTestCases|hidden input|private-answer/);
  body.mode = "untrusted";
  assert.equal((await ask()).status, 400);
  assert.equal(fetch.mock.callCount(), 1);
});

test("locked material stays private across history, AI and admin module routes", async t => {
  setup(t);
  Problem.findOne.mock.mockImplementation(() => query({ ...problem, premiumModule: "DSA" }));
  t.mock.method(Entitlement, "find", () => query([]));
  const fetch = t.mock.method(globalThis, "fetch", async () => {});
  const history = t.mock.method(Submission, "find", () => query([]));
  const routes = [
    ["GET", "/api/problems/sample/submissions"],
    ["POST", "/api/ai/problem-help"],
    ["GET", "/api/problems/sample"],
    ["GET", "/api/modules/%61" + "a".repeat(23) + "/questions"],
  ];
  for (const [method, path] of routes) {
    const result = await request(method, path, { problemId: "sample", problemContext: {} });
    assert.equal(result.status, 403, path);
    assert.equal(result.data.solution, undefined);
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(history.mock.callCount(), 0);
});

test("dashboard scopes activity and recommendations to the session owner", async t => {
  setup(t);
  t.mock.method(DailyChallenge, "findOne", filter => {
    assert.equal(filter.userId, alice._id);
    return query({ problemId: alice._id });
  });
  t.mock.method(PracticeSubmission, "find", () => query([]));
  const find = t.mock.method(Submission, "find", () => query([{
    problemId: problem._id, status: "Accepted", createdAt: new Date(), language: "java",
    code: "private code",
  }]));
  t.mock.method(ContestSettings, "findOne", async () => ({ showLeaderboardToUsers: false }));
  t.mock.method(Entitlement, "find", () => query([]));
  t.mock.method(Language, "find", () => query([]));
  Problem.find.mock.mockImplementation(() => query([
    { ...problem, title: "Arrays", tags: ["array"], difficulty: "Easy" },
    { _id: alice._id, title: "Daily", difficulty: "Easy", tags: ["array"] },
    { _id: bob._id, title: "Next", difficulty: "Easy", tags: ["array"] },
  ]));
  Problem.findOne.mock.mockImplementation(filter => query(filter._id === alice._id
    ? { _id: alice._id, title: "Daily", difficulty: "Easy" }
    : { _id: bob._id, title: "Next", difficulty: "Easy" }));
  const result = await request("GET", "/api/learning/dashboard?userId=" + bob._id);
  assert.equal(result.status, 200);
  assert.deepEqual(find.mock.calls[0].arguments[0], { userId: alice._id });
  assert.equal(result.data.account, alice._id);
  assert.deepEqual(result.data.topics, { quiz: [], coding: [
    { name: "array", solved: 1, total: 3, nextId: alice._id },
  ] });
  assert.equal(result.data.solved, 1);
  assert.equal(result.data.week.at(-1).count, 1);
  assert.equal(result.data.accuracy, null);
  assert.equal(result.data.rank, null);
  assert.equal(result.data.recommendation.topic, "array");
  assert.equal("code" in result.data.recent[0], false);
  assert.equal(result.data.challenge.title, "Daily");
  const filter = Problem.find.mock.calls[0].arguments[0];
  assert.equal(filter.status, "published");
  assert.deepEqual(filter.premiumModule.$in, ["", null]);
  assert.deepEqual(filter["hiddenTestCases.0"], { $exists: true });
  assert.equal(result.data.recommendation.id, bob._id);
});

test("drafts follow the verified account, canonical source and revision", async t => {
  setup(t);
  const path = "/api/learning/workspace/problem/" + problem._id;
  const open = t.mock.method(Workspace, "findOneAndUpdate", () => query({ revision: 0 }));
  const save = t.mock.method(Workspace, "updateOne", async () => ({ matchedCount: 1 }));
  const account = alice._id;
  const draft = { account, language: "python", revision: 0, changes: { python: { code: "", stdin: "sample" } } };
  assert.equal((await request("POST", path, { account: bob._id })).status, 403);
  assert.equal((await request("PUT", path, { ...draft, account: bob._id })).status, 403);
  assert.equal(open.mock.callCount(), 0);
  assert.equal((await request("POST", path, { account, ...claims })).data.revision, 0);
  assert.deepEqual(open.mock.calls[0].arguments[0], { userId: account, source: "problem", target: problem._id });
  for (const invalid of [{ revision: -1 }, { language: "other" }, { changes: { python: { code: 3 } } },
    { changes: { java: { code: "x".repeat(131073), stdin: "" } } }]) {
    assert.equal((await request("PUT", path, { ...draft, ...invalid })).status, 400);
  }
  assert.equal(save.mock.callCount(), 0);
  assert.equal((await request("PUT", path, draft)).data.revision, 1);
  const [filter, update] = save.mock.calls[0].arguments;
  assert.deepEqual(filter, { userId: account, source: "problem", target: problem._id, revision: 0 });
  assert.equal(update.$set["drafts.python"].code, "");
  assert.equal(update.$inc.revision, 1);
  save.mock.mockImplementation(async () => ({ matchedCount: 0 }));
  assert.equal((await request("PUT", path, draft)).status, 409);
  Problem.findOne.mock.mockImplementation(() => query({ ...problem, premiumModule: "DSA" }));
  t.mock.method(Entitlement, "find", () => query([]));
  assert.equal((await request("POST", path, { account })).status, 404);
  assert.equal((await request("PUT", path, draft)).status, 404);
  assert.equal(open.mock.callCount(), 1);
  assert.equal(save.mock.callCount(), 2);
});

test("resume links exclude private code and resolve module and practice routes separately", async t => {
  setup(t);
  t.mock.method(Workspace, "findOne", filter => {
    assert.equal(filter.userId, alice._id);
    const source = filter.source.$in.at(-1);
    return query(source === "compiler" ? null : { source, target: problem._id, openedAt: new Date(),
      drafts: { java: { code: "private" } } });
  });
  t.mock.method(PracticeQuestionData, "findOne", () => query({ title: "Sum" }));
  t.mock.method(Module, "findById", () => query({ title: "Basics", languageId: bob._id }));
  t.mock.method(Language, "findById", () => query({ slug: "java", name: "Java" }));
  const result = await request("GET", "/api/learning/resume?userId=" + bob._id);
  assert.equal(result.status, 200);
  assert.equal(result.data.account, alice._id);
  assert.deepEqual(result.data.items.map(row => row.path).sort(),
    ["/practice-question/" + problem._id, "/practice/java/modules/" + problem._id]);
  assert.ok(!JSON.stringify(result.data).includes("private"));
});

test("practice submissions use the practice judge data and student history only", async t => {
  setup(t);
  Object.assign(process.env, { COMPILER_PROVIDER: "piston",
    PISTON_API_URL: "https://runner.invalid", PISTON_API_TOKEN: "1".repeat(64) });
  t.mock.method(globalThis, "fetch", async url => Response.json(url.endsWith("/runtimes")
    ? [{ language: "python", version: "3" }] : { run: { code: 0, stdout: "42" } }));
  t.mock.method(PracticeQuestionData, "findById", async () => problem);
  const rows = [];
  t.mock.method(PracticeSubmission, "create", async row => {
    rows.push({ ...row, _id: "practice" });
    return rows[0];
  });
  t.mock.method(PracticeSubmission, "find", filter => {
    assert.deepEqual(filter, { problemId: problem._id, userId: alice._id });
    return query(rows);
  });
  const path = "/api/practice-question-data/" + problem._id;
  const body = { ...claims, code: "print(42)", language: "python" };
  const verification = await request("POST", path + "/verify-solution", body);
  assert.equal(verification.data.allPassed, true);
  assert.equal(rows.length, 0);
  assert.equal((await request("POST", path + "/submit-solution", { ...body, contestAttemptId: bob._id })).status, 400);
  assert.equal((await request("POST", path + "/submit-solution", body)).status, 201);
  assert.equal(rows.length, 1);
  assert.equal(String(rows[0].userId), alice._id);
  assert.equal(rows[0].status, "Accepted");
  const history = await request("GET", path + "/submissions");
  assert.equal(history.data.account, alice._id);
  assert.equal(history.data.items.length, 1);
});

test("practice progress separates banks, deduplicates assignments and ignores visits", async t => {
  setup(t);
  const units = ["first", "second", "empty"].map(_id => ({ _id, languageId: "java", title: _id }));
  t.mock.method(Language, "findOne", () => query({ _id: "java", slug: "java" }));
  t.mock.method(Module, "find", () => query(units));
  t.mock.method(Module, "findOne", () => query(units[0]));
  t.mock.method(Entitlement, "find", () => query([]));
  t.mock.method(Workspace, "distinct", () => ["empty"]);
  t.mock.method(PracticeQuestion, "find", filter => {
    assert.equal(filter.status, "active");
    return query([
      { moduleId: "first", problemId: problem._id },
      { moduleId: "first", problemId: problem._id },
      { moduleId: "first", questionId: problem._id },
      { moduleId: "second", problemId: problem._id },
      { moduleId: "empty", problemId: "missing" },
    ].map((link, i) => ({ ...link, _id: String(i) })));
  });
  Problem.find.mock.mockImplementation(filter => {
    assert.equal(filter.status, "published");
    return query([problem]);
  });
  t.mock.method(PracticeQuestionData, "find", () => query([{ ...problem, premiumModule: "PRACTICE" }]));
  for (const bank of [Submission, PracticeSubmission]) {
    t.mock.method(bank, "distinct", (key, filter) => {
      assert.equal(key, "problemId");
      assert.equal(filter.userId, alice._id);
      assert.equal(filter.status, "Accepted");
      return bank === Submission ? [problem._id, problem._id] : [];
    });
  }
  const path = "/api/practice/languages/java/modules";
  const { data } = await request("GET", path);
  assert.equal(data.account, alice._id);
  assert.deepEqual(data.progress, { questionCount: 2, solvedCount: 1, completed: false, progress: 50 });
  assert.deepEqual(data.items.map(item => item.progress), [50, 100, 0]);
  assert.equal(data.items[2].completed, false);
  assert.equal(data.items[2].opened, true);
  const detail = await request("GET", path + "/first/questions");
  assert.equal(detail.data.account, alice._id);
  assert.deepEqual(detail.data.items.map(item => item.completed), [true, false]);
  assert.equal(detail.data.items[1].question.locked, true);
  assert.equal(detail.data.items[1].question.solution, undefined);
  const guest = await request("GET", path, {}, false);
  assert.equal(guest.data.account, null);
  assert.equal(guest.data.progress.solvedCount, 0);
  assert.equal(Submission.distinct.mock.callCount(), 2);
  t.mock.method(Language, "find", () => query([
    { _id: "java", slug: "java", name: "Java" },
    { _id: "rust", slug: "rust", name: "Rust" },
  ]));
  const profile = await request("GET", "/api/learning/paths?userId=" + bob._id);
  assert.equal(profile.status, 200);
  assert.equal(profile.data.account, alice._id);
  const { steps, ...summary } = profile.data.items[0];
  assert.deepEqual(steps.map(step => [step.id, step.completed, step.canPractice]), [
    ["first", false, false], ["second", true, false],
  ]);
  assert.deepEqual(summary, {
    id: "java", name: "Java", slug: "java", moduleCount: 2, completedModules: 1,
    solvedExercises: 1, exerciseCount: 2, assessmentCount: 0, passedAssessments: 0,
    nextModule: "first", progress: data.progress.progress,
  });
  assert.equal(profile.data.items[1].moduleCount, 0);
  assert.equal(profile.data.items[1].progress, 0);
});

test("rounded practice progress reaches 100 only after the final solve", () => {
  const items = Array.from({ length: 200 }, (_, key) => ({ key, completed: key > 0 }));
  assert.equal(summarizeExercises(items).progress, 99);
  items[0].completed = true;
  assert.equal(summarizeExercises(items).progress, 100);
});

test("module objectives and levels are validated and saved by administrators", async t => {
  setup(t, { role: "admin" });
  t.mock.method(Language, "findById", async () => ({ _id: alice._id }));
  t.mock.method(Module, "countDocuments", async () => 2);
  t.mock.method(Module, "create", async row => ({ ...row, _id: bob._id }));
  t.mock.method(Module, "findByIdAndUpdate", async (_id, updates) => ({ _id, ...updates }));
  const path = "/api/languages/" + alice._id + "/modules";
  const update = "/api/modules/" + bob._id;
  const body = { title: "Loops", level: "Beginner", objective: " Count matching numbers. " };
  const result = await request("POST", path, body, true, "admin");
  assert.equal(result.status, 201);
  assert.equal(result.data.module.objective, "Count matching numbers.");
  assert.equal(result.data.module.level, "Beginner");
  assert.equal((await request("PUT", update, { level: "Expert" }, true, "admin")).status, 400);
  assert.equal((await request("POST", path, { ...body, objective: "x".repeat(301) }, true, "admin")).status, 400);
  const edited = await request("PUT", update, { level: "", objective: "Write a loop." }, true, "admin");
  assert.equal(edited.data.module.objective, "Write a loop.");
  assert.equal(edited.data.module.level, "");
});

test("roadmap difficulty respects overrides and only suggests verifiable, accessible work", () => {
  const locked = { question: { ...problem, difficulty: "Hard", premiumModule: "PRACTICE" } };
  const completed = { completed: true, question: { ...problem, difficulty: "Easy" } };
  const exercises = [locked, completed, { question: { difficulty: "Medium" } }];
  assert.deepEqual(roadmapDetails({}, exercises, []), { level: "Advanced", canPractice: false });
  assert.deepEqual(roadmapDetails({ level: "Intermediate" }, exercises, ["PRACTICE"]),
    { level: "Intermediate", canPractice: true });
  assert.deepEqual(roadmapDetails({}, [], []), { level: "", canPractice: false });
});

test("activity calendar reads only the signed-in student's records and returns counts", async t => {
  setup(t);
  for (const model of [Submission, PracticeSubmission]) {
    t.mock.method(model, "find", filter => {
      assert.deepEqual(filter, { userId: alice._id, status: "Accepted" });
      return query([{ problemId: problem._id, status: "Accepted", code: "private", createdAt: new Date() }]);
    });
  }
  LearningAttempt.find.mock.mockImplementation(filter => {
    assert.deepEqual(filter, { userId: alice._id, completedAt: { $ne: null } });
    return query([{ completedAt: new Date(), category: "Java", correctIds: ["private"] }]);
  });
  const result = await request("GET", "/api/learning/activity?userId=" + bob._id);
  assert.equal(result.status, 200);
  assert.equal(result.data.account, alice._id);
  assert.deepEqual(result.data.calendar.days, [
    { date: result.data.calendar.today, coding: 1, practice: 1, quizzes: 1, contests: 0 },
  ]);
  assert.equal(result.data.week.at(-1).count, 1);
  assert.equal(JSON.stringify(result.data).includes("private"), false);
});

test("private history spans both banks with stable boundaries and no list source code", async t => {
  setup(t);
  const date = new Date("2026-12-22T12:00:00Z");
  const rows = Array.from({ length: 61 }, (_, i) => ({
    _id: i.toString(16).padStart(24, "0"), problemId: problem._id, createdAt: date,
    status: "Accepted", language: "python", code: "private", username: "private",
  }));
  for (const model of [Submission, PracticeSubmission]) {
    t.mock.method(model, "find", filter => {
      assert.equal(filter.userId, alice._id);
      assert.equal(filter.status, "Accepted");
      assert.equal(filter.language, "python");
      const before = filter.$or?.[1]._id;
      const source = model === Submission ? rows : [rows[46]];
      return query(source.filter(row => !before || row._id < before.$lt || row._id <= before.$lte)
        .reverse().slice(0, 16));
    });
  }
  const path = "/api/learning/submissions?status=Accepted&language=python&userId=" + bob._id;
  const seen = new Set();
  let cursor = "";
  for (let page = 0; page < 5; page++) {
    const response = await request("GET", path + "&before=" + cursor);
    assert.equal(response.status, 200);
    assert.equal(response.data.account, alice._id);
    assert.equal(JSON.stringify(response.data).includes("private"), false);
    for (const item of response.data.items) seen.add(item.source + item.id);
    cursor = response.data.next;
  }
  assert.equal(cursor, null);
  assert.equal(seen.size, 62);
  for (const filter of ["before=bad", "source=invalid", "status=unknown", "language=invalid"]) {
    assert.equal((await request("GET", "/api/learning/submissions?" + filter)).status, 400);
  }
});

test("source snapshots require matching student, bank, problem and submission", async t => {
  setup(t);
  const detail = t.mock.method(Submission, "findOne", filter => {
    assert.equal(filter.userId, alice._id);
    assert.equal(filter.problemId, problem._id);
    return query(filter._id === alice._id ? { code: "print(42)", language: "python", username: "private" } : null);
  });
  const path = "/api/problems/sample/submissions/";
  const result = await request("GET", path + alice._id + "?userId=" + bob._id);
  assert.deepEqual(result.data, { account: alice._id, code: "print(42)", language: "python" });
  assert.equal((await request("GET", path + bob._id)).status, 404);
  Problem.findOne.mock.mockImplementation(() => query({ ...problem, premiumModule: "DSA" }));
  t.mock.method(Entitlement, "find", () => query([]));
  assert.equal((await request("GET", path + alice._id)).status, 403);
  assert.equal(detail.mock.callCount(), 2);
});

test("explicit rejected submissions keep source and counts without revealing hidden output", async t => {
  setup(t);
  Object.assign(process.env, { COMPILER_PROVIDER: "piston",
    PISTON_API_URL: "https://runner.invalid", PISTON_API_TOKEN: "1".repeat(64) });
  t.mock.method(globalThis, "fetch", async url => Response.json(url.endsWith("/runtimes")
    ? [{ language: "python", version: "3" }] : { run: { code: 0, stdout: "private result" } }));
  const create = t.mock.method(Submission, "create", async row => ({ ...row, _id: alice._id }));
  const result = await request("POST", "/api/problems/sample/submit-solution",
    { ...claims, language: "python", code: "print(0)" });
  assert.equal(result.status, 400);
  assert.equal(result.data.submission.status, "Failed");
  const saved = create.mock.calls[0].arguments[0];
  assert.equal(saved.verdict, "Wrong answer");
  assert.equal(saved.userId, alice._id);
  assert.equal(saved.code, "print(0)");
  assert.equal(saved.passedCount, 0);
  assert.equal(saved.totalCount, 1);
  assert.equal(JSON.stringify([result.data, saved]).includes("private result"), false);
});

test("problem and practice hints respect access and omit answers and private tests", async t => {
  setup(t);
  const row = { ...problem, hints: ["First step", "", "Check bounds"], status: "published" };
  Problem.findOne.mock.mockImplementation(() => query(row));
  t.mock.method(PracticeQuestionData, "findById", async () => row);
  t.mock.method(Entitlement, "find", () => query([]));
  for (const path of ["/api/problems/sample", "/api/practice-question-data/" + problem._id]) {
    const result = await request("GET", path);
    assert.equal(result.status, 200);
    assert.deepEqual(result.data.hints, row.hints);
    assert.equal(result.data.hiddenTestCases, undefined);
    assert.equal(result.data.solution, undefined);
    assert.equal(result.data.explanation, undefined);
  }
  row.premiumModule = "PRACTICE";
  for (const path of ["/api/problems/sample", "/api/practice-question-data/" + problem._id]) {
    const result = await request("GET", path);
    assert.equal(result.status, 403);
    assert.equal(result.data.hints, undefined);
  }
});
