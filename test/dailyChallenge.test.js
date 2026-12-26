import test from "node:test";
import assert from "node:assert/strict";
import { chooseChallenge, dailyChallenge } from "../server/dailyChallenge.js";
import { DailyChallenge, Problem, Submission, Entitlement, PremiumTrial } from "../server/db.js";
import { processDailyChallengeUsers, sendTemplateEmail } from "../server/dailyChallengeEmail.js";

const item = (_id, difficulty = "Easy", topic = "Arrays") =>
  ({ _id, title: "Problem " + _id, difficulty, tags: [topic] });
const query = result => ({
  select() { return this; }, sort() { return this; }, limit() { return this; },
  lean: async () => result,
});
const date = "2026-12-24";
const owner = "a".repeat(24);
const solved = problemId => ({ problemId, createdAt: new Date("2026-12-23T18:30:00Z") });

test("skill uses distinct verified solves, recent topics and fresh unsolved questions", () => {
  const easy = Array.from({ length: 5 }, (_, i) => item(String(i)));
  const medium = Array.from({ length: 5 }, (_, i) => item("m" + i, "Medium"));
  const bank = [...easy, item("strings", "Easy", "Strings"), ...medium, item("hard", "Hard")];
  assert.equal(chooseChallenge(bank, [], []).problemId, "0");
  assert.equal(chooseChallenge(bank, Array(10).fill(solved("0")), []).problemId, "1");
  assert.equal(chooseChallenge(bank, [solved("0")], [solved("1")]).problemId, "2");
  assert.equal(chooseChallenge(bank, easy.map(p => solved(p._id)), []).problemId, "m0");
  assert.equal(chooseChallenge(bank, medium.map(p => solved(p._id)), []).problemId, "hard");
  assert.equal(chooseChallenge(bank, bank.map(p => solved(p._id)), []), null);
  assert.equal(chooseChallenge([bank[5], ...easy], [solved("1")], []).problemId, "0");
  assert.equal(chooseChallenge([item("1"), item("2")], [], [solved("1"), solved("2")]).problemId, "2");
});

test("email and dashboard keep the same assignment and completion only counts in the India day", async t => {
  let stored;
  t.mock.method(DailyChallenge, "findOne", key => {
    assert.deepEqual(key, { userId: owner, date });
    return query(stored);
  });
  t.mock.method(DailyChallenge, "find", () => query([]));
  const assign = t.mock.method(DailyChallenge, "findOneAndUpdate", (key, update, options) => {
    assert.equal(options.upsert, true);
    stored = update.$setOnInsert;
    return query(stored);
  });
  t.mock.method(Problem, "find", filter => {
    assert.equal(filter.status, "published");
    assert.deepEqual(filter.premiumModule.$in, ["", null]);
    assert.deepEqual(filter["hiddenTestCases.0"], { $exists: true });
    return query([item("one"), item("two")]);
  });
  t.mock.method(Problem, "findOne", filter => query(item(filter._id)));
  t.mock.method(Entitlement, "find", () => query([]));
  t.mock.method(PremiumTrial, "findById", () => query(null));
  t.mock.method(Submission, "find", filter => {
    assert.deepEqual(filter, { userId: owner, status: "Accepted" });
    return query([]);
  });
  const email = await dailyChallenge(owner, date);
  assert.equal(email.id, "one");
  assert.equal(email.completed, false);
  const read = accepted => dailyChallenge(owner, date, { accepted, modules: [] });
  assert.equal((await read([solved("two")])).id, email.id);
  assert.equal((await read([solved("two")])).completed, false);
  for (const [time, completed] of [["2026-12-23T18:29:59Z", false],
    ["2026-12-23T18:30:00Z", true], ["2026-12-24T18:30:00Z", false]]) {
    assert.equal((await read([{ problemId: "one", createdAt: new Date(time) }])).completed, completed);
  }
  assert.equal(assign.mock.callCount(), 1);
  Problem.findOne.mock.mockImplementation(() => query(null));
  assert.equal(await read([]), null);
});

test("concurrent assignment uses the unique index winner and checks access before returning metadata", async t => {
  assert.ok(DailyChallenge.schema.indexes().some(([keys, opts]) => keys.userId && keys.date && opts.unique));
  let stored;
  t.mock.method(DailyChallenge, "findOne", () => query(stored));
  t.mock.method(DailyChallenge, "find", () => query([]));
  t.mock.method(DailyChallenge, "findOneAndUpdate", () => {
    stored = { problemId: "winner" };
    throw Object.assign(new Error("concurrent insert"), { code: 11000 });
  });
  t.mock.method(Problem, "find", () => query([item("other")]));
  t.mock.method(Problem, "findOne", filter => {
    assert.equal(filter._id, "winner");
    assert.equal(filter.status, "published");
    return query(filter.premiumModule.$in.includes("DSA") ? item("winner") : null);
  });
  const load = modules => dailyChallenge(owner, date, { accepted: [], modules });
  assert.equal((await load(["DSA"])).id, "winner");
  assert.equal(await load([]), null);
});

test("reminders skip completed and unavailable challenges and dry runs never assign", async () => {
  const users = ["complete", "empty", "ready"].map(_id =>
    ({ _id, email: _id + "@example.org", dailyChallengeEmailOptIn: true }));
  const lookups = [], sent = [];
  const options = {
    users, scheduledDate: date, logger: { info() {}, error() {} },
    getChallenge: async id => {
      lookups.push(id);
      return id === "empty" ? null : { id: "one", completed: id === "complete" };
    },
    reserve: async user => user,
    update: async () => {},
    send: async (user, day, challenge) => { sent.push([user._id, day, challenge.id]); return { id: "message" }; },
  };
  await processDailyChallengeUsers({ ...options, dryRun: true });
  assert.deepEqual(lookups, []);
  const result = await processDailyChallengeUsers(options);
  assert.equal(result.skipped, 2);
  assert.deepEqual(sent, [["ready", date, "one"]]);
});

test("only declared challenge fields reach the template and links use the frontend origin", async () => {
  let variables;
  await sendTemplateEmail({
    resend: { emails: { send: async payload => {
      variables = payload.template.variables;
      return { data: { id: "mock" } };
    } } },
    user: { _id: owner, email: "student@example.org" }, scheduledDate: date,
    config: { publicUrl: "https://api.example.org", appUrl: "https://app.example.org", unsubscribeSecret: "mock" },
    variableMap: new Map([["problem", "challengeTitle"], ["link", "challengeUrl"],
      ["level", "challengeDifficulty"], ["topic", "challengeTopic"]]),
    challenge: { id: "one", title: "First", difficulty: "Easy", topic: "Loops" },
  });
  assert.deepEqual(variables, { problem: "First", link: "https://app.example.org/problem/one",
    level: "Easy", topic: "Loops" });
});
