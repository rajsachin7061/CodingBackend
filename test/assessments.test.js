import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mongoose from "mongoose";
import { browserHeaders } from "./mockDatabase.js";
import { handleApiRequest } from "../server/apiHandler.js";
import { JavaCertificate, Submission, PracticeSubmission, connectDb, ContestSettings, LearningAttempt, AuthSession, AssessmentAttempt, Language, User, Question, Problem, Module, PracticeQuestion } from "../server/db.js";
import { scoreAttempt, publicAttempt, validateResponses, startAssessmentScheduler } from "../server/assessments.js";

const sample = { active: true, rules: { passing: 75 }, items: [
  { kind: "mcq", marks: 3, answer: "yes", display: { options: ["yes", "no"] } },
  { kind: "coding", marks: 7, tests: [{ input: "secret" }], display: { title: "Number" } }],
  responses: [{ choice: 0 }, {}], submissions: { 1: { accepted: true } } };
test("weighted marks require a submitted judge verdict and exact passing threshold", () => {
  assert.equal(scoreAttempt(sample).earned, 10);
  assert.equal(scoreAttempt({ ...sample, submissions: {} }).passed, false);
  assert.equal(scoreAttempt({ ...sample, items: sample.items.slice(0,1) }).percentage, 100);
  assert.equal(scoreAttempt({ ...sample, responses: [{ choice: 1 }], rules: { passing: 70 } }).passed, true);
  assert.equal(scoreAttempt({ ...sample, items: sample.items.slice(1), submissions: { 0: { accepted: true } } }).coding, 7);
});
test("private fields are excluded and client scores or forged acceptances cannot be saved", () => {
  assert.doesNotMatch(JSON.stringify(publicAttempt(sample)), /secret|answer|tests|accepted/);
  assert.throws(() => validateResponses(sample.items, [{ choice: 2 }, {}]));
  const responses = validateResponses(sample.items, [{ choice: 0, score: 100 }, { accepted: true }]);
  assert.equal(responses[0].score, undefined);
  assert.equal(responses[1].accepted, undefined);
});

test("isolated MongoDB assessment lifecycle, ownership, deadlines, snapshots and awards",
  { skip: !process.env.MONGOD_BINARY, timeout: 60000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), "codesnipers-test-"));
    const server = createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    const db = spawn(process.env.MONGOD_BINARY, ["--dbpath", dir, "--bind_ip", "127.0.0.1", "--port", String(port)],
      { windowsHide: true, stdio: "ignore" });
    t.after(async () => {
      await mongoose.disconnect();
      if (db.exitCode === null && db.signalCode === null) {
        const closed = once(db, "exit");
        db.kill();
        await closed;
      }
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    Object.assign(process.env, { MONGODB_URI: "mongodb://127.0.0.1:" + port,
      MONGODB_DB_NAME: "isolated", CORS_ORIGIN: "https://app.example.org", COMPILER_PROVIDER: "piston",
      PISTON_API_URL: "https://runner.invalid/api/v2", PISTON_API_TOKEN: "a".repeat(64) });
    t.mock.method(globalThis, "fetch", async url => url.endsWith("runtimes") ?
      Response.json([{ language: "python", version: "3.12" }]) : Response.json({ run: { code: 0, stdout: "42" } }));
    await connectDb();
    const tokens = {};
    for (const name of ["admin", "alice", "bob"]) {
      const user = await User.create({ name, email: name + "@example.org", passwordHash: "$argon2id$test" });
      tokens[name] = name.padEnd(43, "t");
      await AuthSession.create({ userId: user._id, role: name === "admin" ? name : "user", cookieVersion: 1,
        tokenHash: createHash("sha256").update(tokens[name]).digest("hex"), expiresAt: new Date(Date.now() + 600000) });
    }
    async function api(method, url, body = {}, name = "alice", expect = 200) {
      const req = Readable.from([Buffer.from(JSON.stringify(body))]);
      Object.assign(req, { url, method, headers: browserHeaders(name === "admin" ? name : "user", tokens[name]) });
      const res = { setHeader() {}, writeHead(status) { this.status = status; }, end(json) { this.data = JSON.parse(json); } };
      await handleApiRequest(req, res);
      assert.equal(res.status, expect, url + " " + JSON.stringify(res.data));
      return res.data;
    }
    await t.test("managed limits use atomic MongoDB reservations per execution", async () => {
      const body = { language: "python", code: "print(42)" };
      Object.assign(process.env, { COMPILER_PROVIDER: "onlinecompiler", ONLINECOMPILER_API_KEY: "mock.quota-key",
        ONLINECOMPILER_PER_MINUTE: "2", ONLINECOMPILER_PER_MONTH: "1" });
      try {
        const before = fetch.mock.callCount();
        await api("POST", "/api/compile", body);
        const monthly = await api("POST", "/api/compile", body, "alice", 429);
        assert.ok(monthly.retryAfterSeconds > 0);
        const minute = await api("POST", "/api/compile", body, "alice", 429);
        assert.ok(minute.retryAfterSeconds <= 60);
        assert.equal(fetch.mock.callCount() - before, 2);
      } finally {
        process.env.COMPILER_PROVIDER = "piston";
        delete process.env.ONLINECOMPILER_API_KEY;
        delete process.env.ONLINECOMPILER_PER_MINUTE;
        delete process.env.ONLINECOMPILER_PER_MONTH;
      }
    });
    await t.test("authenticated dashboard ranks match the published board even with tied scores", async () => {
      const settings = await ContestSettings.create({ showLeaderboardToUsers: true });
      const path = "/api/learning/dashboard";
      assert.equal((await api("GET", path)).rank, null);
      const contestKey = JSON.stringify([settings.contestName, settings.startAt, settings.endAt,
        settings.selectedQuestionIds, settings.contestQuestionCount, settings.contestDurationSeconds]);
      const ids = await User.find({ name: { $in: ["alice", "bob"] } }).distinct("_id");
      const run = { category: "Contest", contestKey, completedAt: new Date(), score: 1, itemIds: ["problem"] };
      await LearningAttempt.create([
        { ...run, userId: ids[0], elapsedSeconds: 20 },
        { ...run, userId: ids[1], elapsedSeconds: 10 },
      ]);
      const { items } = await api("GET", "/api/learning/leaderboard");
      assert.equal(items.length, 2);
      for (const [i, student] of items.entries()) {
        const data = await api("GET", path, {}, student.name);
        assert.equal(data.rank, i + 1);
      }
      await ContestSettings.updateOne({ _id: settings._id }, { showLeaderboardToUsers: false });
      assert.equal((await api("GET", path)).rank, null);
    });
    const lang = await Language.create({ name: "Python", slug: "python" });
    const q = await Question.create({ category: "Python", question: "2+2?", options: ["4","5"], answer: "4" });
    const p = await Problem.create({ title: "Answer", slug: "answer", difficulty: "Easy", hiddenTestCases: [{ input: "secret", output: "42" }] });
    const unit = await Module.create({ languageId: lang._id, title: "First" });
    await PracticeQuestion.create({ moduleId: unit._id, problemId: p._id, questionType: "global" });
    const config = { moduleType: "final_assessment", title: "Exam", assessment: { status: "draft",
      minutes: 20, passing: 80, maxAttempts: 2, requirePrevious: true, certify: true,
      shuffleQuestions: false, shuffleOptions: true, items: [
        { kind: "mcq", id: String(q._id), marks: 3 }, { kind: "coding", id: String(p._id), marks: 7 }] } };
    const modules = "/api/languages/" + lang._id + "/modules";
    const path = "/api/practice/languages/python/modules";
    await api("POST", modules, config, "alice", 403);
    const { module: exam } = await api("POST", modules, config, "admin", 201);
    assert.equal((await api("GET", path)).items.length, 1);
    const profilePaths = "/api/learning/paths";
    assert.equal((await api("GET", profilePaths)).items[0].assessmentCount, 0);
    await api("GET", "/api/admin/assessments/bank", {}, "alice", 403);
    const start = "/api/assessments/" + exam.id + "/start";
    const update = "/api/modules/" + exam.id;
    config.assessment.status = "published";
    await api("PUT", update, config, "admin");
    await api("POST", start, {}, "alice", 403);
    config.assessment.requirePrevious = false;
    await api("PUT", update, config, "admin");
    await api("POST", start, {}, "guest", 401);
    const [first, duplicate] = await Promise.all([api("POST", start), api("POST", start)]);
    assert.equal(first.id, duplicate.id);
    const firstUrl = "/api/assessments/" + first.id;
    await api("GET", firstUrl, {}, "bob", 404);
    await api("POST", firstUrl + "/finish", {}, "bob", 404);
    assert.equal((await api("GET", firstUrl + "/clock")).expiresAt, first.expiresAt);
    await api("DELETE", update, {}, "admin", 409);
    await AssessmentAttempt.updateOne({ _id: first.id }, { expiresAt: new Date(Date.now() - 100) });
    const stop = startAssessmentScheduler();
    t.after(stop);
    for (let i = 0; i < 40 && await AssessmentAttempt.exists({ _id: first.id, active: true }); i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal((await AssessmentAttempt.findById(first.id)).result.passed, false);
    await api("POST", firstUrl + "/save", { revision: 0, responses: [{choice: 0}, {}] }, "alice", 409);
    assert.equal((await api("GET", firstUrl)).result.passed, false);
    const attempt = await api("POST", start, { previousId: first.id });
    const url = "/api/assessments/" + attempt.id;
    assert.equal(attempt.number, 2);
    assert.doesNotMatch(JSON.stringify(attempt), /answer|secret|hiddenTestCases/);
    config.assessment.items[0].marks = 30;
    await api("PUT", update, config, "admin");
    await Question.updateOne({ _id: q._id }, { answer: "5" });
    const code = { language: "python", code: "print(42)", index: 1 };
    const responses = [{ choice: attempt.items[0].options.indexOf("4") }, { drafts: { python: { code: code.code, stdin: "" } } }];
    await api("POST", url + "/save", { revision: 0, responses });
    await api("POST", url + "/save", { revision: 0, responses }, "alice", 409);
    const resumed = await api("GET", url);
    assert.equal(resumed.expiresAt, attempt.expiresAt);
    assert.equal(resumed.responses[1].drafts.python.code, code.code);
    await api("POST", url + "/submit-solution", code, "alice", 409);
    assert.ok((await api("POST", url + "/verify-solution", code)).allPassed);
    await api("POST", url + "/submit-solution", { ...code, code: "print(99)" }, "alice", 409);
    await api("POST", url + "/submit-solution", code);
    const results = await Promise.all([api("POST", url + "/finish"), api("POST", url + "/finish")]);
    assert.equal(results[0].result.earned, 10);
    const cert = results[0].certificateId;
    assert.ok(cert && cert === results[1].certificateId);
    assert.equal((await api("GET", "/api/certificates")).items.length, 1);
    assert.equal((await api("GET", "/api/certificates/" + cert, {}, "guest")).student, "alice");
    assert.equal((await api("GET", path)).progress.solvedCount, 1);
    const card = (await api("GET", profilePaths)).items[0];
    assert.equal(card.moduleCount, 2);
    assert.equal(card.completedModules, 1);
    assert.equal(card.passedAssessments, 1);
    assert.equal(card.solvedExercises, 0);
    assert.equal(card.progress, 50);
    assert.equal((await api("GET", profilePaths, {}, "bob")).items[0].progress, 0);
    await api("POST", start, {}, "alice", 403);
    await api("PUT", "/api/admin/assessments/" + attempt.id + "/certificate", { revoked: true }, "admin");
    await api("GET", "/api/certificates/" + cert, {}, "guest", 404);

    const single = { ...config, title: "One chance", assessment: { ...config.assessment,
      maxAttempts: 1, items: config.assessment.items.slice(0,1), recordActivity: true } };
    const one = (await api("POST", modules, single, "admin", 201)).module;
    const onePath = "/api/assessments/" + one.id + "/start";
    const limited = await api("POST", onePath, {}, "bob");
    const limitedPath = "/api/assessments/" + limited.id;
    const payload = { revision: 0, saveId: "f".repeat(36), responses: [{ review: true }], integrity: { hidden: 2, exits: 1 } };
    await api("POST", limitedPath + "/save", payload, "bob");
    assert.equal((await api("POST", limitedPath + "/save", payload, "bob")).revision, 1);
    await api("POST", limitedPath + "/finish", { earned: 30, passed: true }, "bob");
    await api("POST", onePath, { previousId: limited.id }, "bob", 403);
    const report = await api("GET", "/api/admin/assessments/" + one.id, {}, "admin");
    assert.equal(report.items[0].integrity.hidden, 2);
    assert.equal(report.items[0].result.earned, 0);
    const exhausted = (await api("GET", path, {}, "bob")).items.find(u => u.id === one.id);
    assert.equal(exhausted.assessment.status, "exhausted");

    await t.test("profile analytics scopes retries, language skills and topics to the session", async () => {
      const bob = await User.findOne({ name: "bob" });
      const url = "/api/learning/analytics?userId=other";
      const row = { userId: bob._id, problemId: p._id, language: "cpp", code: "private code" };
      await Problem.updateOne({ _id: p._id }, { tags: ["Logic", "logic"], status: "published" });
      await Submission.insertMany([row, { ...row, status: "Failed" }, { ...row, language: "python" }]);
      await PracticeSubmission.insertMany([{ ...row, status: "Failed" }, { ...row, status: "Failed" }]);
      await Submission.collection.insertOne({ ...row, userId: null, userEmail: bob.email,
        problemId: new mongoose.Types.ObjectId(), status: "Accepted" });
      await LearningAttempt.create({ userId: bob._id, category: "Mixed", score: 1,
        itemIds: [String(q._id)], correctIds: [String(q._id)], completedAt: new Date() });
      const data = await api("GET", url, {}, "bob");
      assert.equal(data.account, String(bob._id));
      assert.deepEqual(data.skills, [
        { language: "cpp", attempted: 2, solved: 1 }, { language: "python", attempted: 1, solved: 1 },
      ]);
      assert.deepEqual(data.topics.coding, [{ name: "Logic", solved: 1, total: 1, nextId: null }]);
      assert.deepEqual(data.topics.quiz, [{ category: "Python", total: 1, correct: 1 }]);
      assert.doesNotMatch(JSON.stringify(data), /private code|@example/);
      assert.deepEqual((await api("GET", url)).skills, []);
    });

    await t.test("XP uses distinct authenticated achievements across banks, quiz retries and finals", async () => {
      const bob = await User.findOne({ name: "bob" });
      const url = "/api/learning/experience?xp=9999&userId=" + bob._id;
      const alice = await api("GET", url);
      assert.equal(alice.total, 50);
      assert.equal(alice.sources.find(s => s.key === "finals").count, 1);
      const before = await api("GET", url, {}, "bob");
      assert.equal(before.total, 12);
      await LearningAttempt.create({ userId: bob._id, completedAt: new Date(), category: "Python",
        itemIds: [String(q._id)], correctIds: [String(q._id)] });
      await PracticeSubmission.create({ userId: bob._id, problemId: p._id, language: "cpp", status: "Accepted" });
      const after = await api("GET", url, {}, "bob");
      assert.deepEqual(after.sources.map(s => s.count), [1, 1, 1, 0]);
      assert.equal(after.total, 22);
      assert.deepEqual(await api("GET", url, {}, "bob"), after);
    });

    await t.test("Java milestone excludes quizzes, repeats and unverified work, and stores one dated award", async () => {
      const alice = await User.findOne({ name: "alice" });
      const bob = await User.findOne({ name: "bob" });
      const problemId = () => new mongoose.Types.ObjectId();
      const solved = { userId: alice._id, language: "java", status: "Accepted", verdict: "Accepted",
        passedCount: 2, totalCount: 2, createdAt: new Date("2025-01-01T12:00:00Z") };
      const ids = Array.from({ length: 99 }, problemId);
      await LearningAttempt.create({ userId: alice._id, category: "Java", score: 100, completedAt: new Date(),
        itemIds: Array.from({length:100}, (_,i) => String(i)), correctIds: Array.from({length:100}, (_,i) => String(i)) });
      const list = () => api("GET", "/api/certificates");
      assert.deepEqual((await list()).java, { solved: 0, required: 100 });
      await Submission.collection.insertMany([
        ...ids.map(id => ({ ...solved, problemId: id })),
        { ...solved, problemId: ids[0], createdAt: new Date("2026-05-01") },
        { ...solved, problemId: problemId(), status: "Failed" },
        { ...solved, problemId: problemId(), language: "python" },
        { ...solved, problemId: problemId(), contestAttemptId: problemId() },
        { ...solved, problemId: problemId(), passedCount: 1 },
        { ...solved, problemId: problemId(), passedCount: 0, totalCount: 0 },
        { ...solved, problemId: problemId(), userId: bob._id },
        { ...solved, problemId: problemId(), userId: null, userEmail: alice.email },
      ]);
      const before = await list();
      assert.equal(before.java.solved, 99);
      assert.equal(before.items.length, 0);
      const date = new Date("2025-02-01T19:00:00Z");
      await PracticeSubmission.collection.insertOne({ ...solved, problemId: problemId(), createdAt: date });
      const results = await Promise.all([list(), list(), list()]);
      const award = results[0].items[0];
      assert.equal(award.kind, "java-100");
      assert.equal(award.completedAt, date.toISOString());
      assert.ok(results.every(r => r.items.length === 1 && r.items[0].id === award.id));
      assert.equal(await JavaCertificate.countDocuments(), 1);
      assert.equal((await api("GET", "/api/certificates", {}, "bob")).java.solved, 1);
      await User.updateOne({ _id: alice._id }, { name: "New name" });
      assert.deepEqual((await list()).items[0], award);
      const verified = await api("GET", "/api/certificates/" + award.id, {}, "guest");
      assert.deepEqual(verified, award);
      assert.equal(verified.student, "alice");
      assert.equal(verified.email, undefined);
      await api("GET", "/api/certificates", {}, "guest", 401);
    });

    await t.test("public developer profiles require explicit publication and allow only selected public fields", async () => {
      const edit = "/api/profile/developer", publish = "/api/profile/public-settings";
      const url = "/api/public/profiles/bob_dev";
      const initial = await api("GET", edit, {}, "bob");
      assert.equal(initial.published, false);
      await api("GET", edit, {}, "guest", 401);
      await api("GET", edit, {}, "admin", 403);
      const draft = { ...initial, handle: "Bob_Dev", published: true, fields: {
        displayName: "Bobby", email: "private@example.org", resume: {}, statistics: true,
        links: { github: "https://github.com/example" }, certificates: [cert],
        projects: [{ title: "App", stack: "Java", code: "secret" }],
      } };
      await api("PATCH", edit, { ...draft, handle: "Admin" }, "bob", 400);
      await api("PATCH", edit, { ...draft, fields: { links: { github: "https://github.com.fake.test" } } }, "bob", 400);
      await api("PATCH", edit, draft, "alice", 409);
      const preview = await api("POST", "/api/profile/preview", draft, "bob");
      assert.equal(preview.stats.solved, 2);
      assert.deepEqual(preview.certificates, []);
      assert.doesNotMatch(JSON.stringify(preview), /secret|email|resume|@example|userId|account|private code/);
      const saved = await api("PATCH", edit, draft, "bob");
      assert.equal(saved.handle, "bob_dev");
      assert.equal(saved.published, false);
      await api("GET", url, {}, "guest", 404);
      const other = await api("GET", edit);
      await api("PATCH", edit, { ...other, handle: "BOB_DEV" }, "alice", 409);
      assert.equal((await api("GET", "/api/profile/username-availability?handle=Bob_Dev")).available, false);
      const live = await api("PATCH", publish, { ...saved, published: true }, "bob");
      assert.deepEqual(await api("GET", url, {}, "guest"), preview);
      const hidden = await api("POST", "/api/profile/preview", { ...live,
        fields: { ...live.fields, statistics: false, calendar: false, paths: false } }, "bob");
      assert.ok(!("stats" in hidden) && !("calendar" in hidden) && !("completedPaths" in hidden));
      const visible = await api("POST", "/api/profile/preview", { ...live,
        fields: { ...live.fields, calendar: true, paths: true } }, "bob");
      assert.ok(Array.isArray(visible.completedPaths));
      assert.ok(Array.isArray(visible.calendar.days));
      assert.doesNotMatch(JSON.stringify(visible), /problemId|moduleId|account|userId|@example/);
      assert.equal((await api("GET", url + "?meta=1", {}, "guest")).displayName, "Bobby");
      await api("PATCH", edit, { ...live, handle: "different" }, "bob", 400);
      await User.updateOne({ _id: saved.account }, { blocked: true });
      await api("GET", url, {}, "guest", 404);
      await api("GET", url + "?meta=1", {}, "guest", 404);
      await User.updateOne({ _id: saved.account }, { blocked: false });
      await api("PATCH", publish, { ...live, published: false }, "bob");
      await api("PATCH", publish, { ...live, published: true }, "bob", 409);
      await api("GET", url, {}, "guest", 404);
    });

    await Problem.updateOne({ _id: p._id }, { premiumModule: "DSA" });
    const premium = (await api("POST", modules, { ...config, title: "Premium",
      assessment: { ...config.assessment, maxAttempts: 0, items: config.assessment.items.slice(1) } }, "admin", 201)).module;
    const restricted = (await api("GET", path, {}, "bob")).items.find(u => u.id === premium.id);
    assert.equal(restricted.assessment.status, "locked");
    await api("POST", "/api/assessments/" + premium.id + "/start", {}, "bob", 403);
  });
