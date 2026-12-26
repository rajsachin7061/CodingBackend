import test from "node:test";
import assert from "node:assert/strict";
import { LearningAttempt, Submission, Question, Problem } from "../server/db.js";
import { startAttempt, recordAnswer, finishAttempt, checkContestSubmission,
  contestEnd, summarizeAttempts, leaderboard } from "../server/learning.js";

const alice = "a".repeat(24);
const bob = "b".repeat(24);
const id = "1".repeat(24);
const first = "2".repeat(24);
const second = "3".repeat(24);
const question = { _id: first, question: "1+1?", options: ["1", "2"], answer: "2" };
const query = value => ({ sort() { return this; }, select() { return this; }, lean: async () => value });

function fixture(t) {
  let row;
  t.mock.method(Question, "find", () => query([question]));
  t.mock.method(Problem, "find", () => query([{ _id: first }, { _id: second }]));
  t.mock.method(LearningAttempt, "create", async data => {
    row = { ...data, _id: id, answers: [], createdAt: new Date() };
    return structuredClone(row);
  });
  t.mock.method(LearningAttempt, "findOne", filter =>
    query(filter.userId === row.userId && filter._id === id ? structuredClone(row) : null));
  t.mock.method(LearningAttempt, "updateOne", async (filter, update) => {
    assert.equal(filter.userId, alice);
    if (filter.answers.$size !== row.answers.length || row.completedAt) return { modifiedCount: 0 };
    row.answers.push(update.$push.answers);
    return { modifiedCount: 1 };
  });
  t.mock.method(LearningAttempt, "findOneAndUpdate", (filter, update) => {
    assert.equal(filter.userId, alice);
    assert.equal(filter.completedAt, null);
    if (row.completedAt) return query(null);
    Object.assign(row, update.$set);
    for (const field of Object.keys(update.$unset)) delete row[field];
    return query(structuredClone(row));
  });
  return () => row;
}

test("quiz bank and grade are server-owned, with one immutable choice per item", async t => {
  const row = fixture(t);
  const start = await startAttempt(alice, { category: "Java", userId: bob, score: 100 }, {});
  assert.equal(row().userId, alice);
  assert.deepEqual(start.items, [{ id: first, question: "1+1?", options: ["1", "2"] }]);
  await assert.rejects(finishAttempt(alice, id), { statusCode: 409 });
  await assert.rejects(recordAnswer(bob, id, {}), { statusCode: 404 });
  await assert.rejects(recordAnswer(alice, id, { itemId: first, choice: "3" }), { statusCode: 400 });
  const answer = { itemId: first, choice: "1", correct: true, score: 999 };
  assert.deepEqual(await recordAnswer(alice, id, answer), { correct: false });
  assert.deepEqual(await recordAnswer(alice, id, answer), { correct: false });
  await assert.rejects(recordAnswer(alice, id, { itemId: first, choice: "2" }), { statusCode: 409 });
  assert.equal((await finishAttempt(alice, id)).score, 0);
  assert.equal(row().keys, undefined);
  assert.equal(row().discardAt, undefined);
});

test("concurrent completion and repeated finish publish one result only", async t => {
  const row = fixture(t);
  await startAttempt(alice, { category: "Java" }, {});
  await recordAnswer(alice, id, { itemId: first, choice: "2" });
  const [a, b] = await Promise.all([finishAttempt(alice, id), finishAttempt(alice, id)]);
  assert.equal(a.score, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(await finishAttempt(alice, id), a);
  assert.equal(row().correctIds.length, 1);
  await assert.rejects(finishAttempt(bob, id), { statusCode: 404 });
});

test("certificate progress is unique correct questions, separate from quiz accuracy", () => {
  const result = { category: "Java", itemIds: [first, second], correctIds: [first], score: 1 };
  const stats = summarizeAttempts([result, result]);
  assert.equal(stats.categories.Java.solved, 1);
  assert.equal(stats.completedQuizzes, 2);
  assert.equal(stats.accuracy, 50);
  assert.equal(stats.totalCorrect, 2);
});

const settings = { isScheduled: true, startAt: new Date(Date.now() - 10000),
  endAt: new Date(Date.now() + 120000), contestName: "Weekly",
  contestDurationSeconds: 60, selectedQuestionIds: [first, second], contestQuestionCount: 2 };

test("server enforces scheduled opening and the earlier of both deadlines", () => {
  const now = Date.now();
  assert.equal(+contestEnd(settings, now), now + 60000);
  assert.equal(+contestEnd(settings, +settings.endAt - 100), +settings.endAt);
  assert.throws(() => contestEnd(settings, +settings.startAt - 1), { statusCode: 403 });
  assert.throws(() => contestEnd(settings, +settings.endAt), { statusCode: 403 });
});

test("contest score is limited to unique, accepted, in-window submissions on that attempt", async t => {
  const row = fixture(t);
  await startAttempt(alice, { category: "__contest__", firstId: bob }, settings);
  assert.deepEqual(row().itemIds, [first, second]);
  assert.equal(await checkContestSubmission(alice, id, first), id);
  await assert.rejects(checkContestSubmission(bob, id, first), { statusCode: 404 });
  await assert.rejects(checkContestSubmission(alice, id, bob), { statusCode: 409 });
  await assert.rejects(recordAnswer(alice, id, { itemId: first, choice: "2" }), { statusCode: 400 });
  t.mock.method(Submission, "distinct", async (field, filter) => {
    assert.equal(field, "problemId");
    assert.equal(filter.userId, alice);
    assert.equal(filter.contestAttemptId, id);
    assert.equal(filter.status, "Accepted");
    assert.ok(filter.createdAt.$lte <= row().endsAt);
    assert.deepEqual(filter.createdAt.$gte, row().createdAt);
    return [first, first, bob];
  });
  await assert.rejects(finishAttempt(alice, id), { statusCode: 409 });
  row().createdAt = new Date(Date.now() - 61000);
  row().endsAt = new Date(+row().createdAt + 60000);
  await assert.rejects(checkContestSubmission(alice, id, second), { statusCode: 409 });
  const result = await finishAttempt(alice, id);
  assert.equal(result.score, 1);
  assert.equal(result.elapsedSeconds, 60);
});

test("unpublished or ongoing scheduled leaderboards stay private", async t => {
  const aggregate = t.mock.method(LearningAttempt, "aggregate", async () => []);
  assert.deepEqual(await leaderboard(settings), []);
  assert.deepEqual(await leaderboard({ ...settings, showLeaderboardToUsers: true }), []);
  assert.equal(aggregate.mock.callCount(), 0);
  await leaderboard({ ...settings, showLeaderboardToUsers: true, endAt: new Date(0) });
  assert.equal(aggregate.mock.callCount(), 1);
  assert.equal(JSON.stringify(aggregate.mock.calls[0].arguments).includes("email"), false);
});

test("dashboard counts unique solves per day, retaining activity across repeat solves", async () => {
  const { solveActivity, dayKey } = await import("../server/dashboard.js");
  const today = new Date("2026-01-01T18:30:00Z");
  assert.equal(dayKey(today), "2026-01-02");
  const solve = (problemId, daysAgo) => ({
    problemId, createdAt: new Date(+today - daysAgo * 86400000), status: "Accepted",
  });
  const rows = [solve("one", 0), solve("one", 0), solve("two", 0), solve("two", 1),
    solve("one", 2), solve("one", 5), { ...solve("other", 3), status: "Failed" }];
  const activity = solveActivity(rows, today);
  assert.equal(activity.unique.length, 2);
  assert.deepEqual(activity.week.map(day => day.count), [0, 1, 0, 0, 1, 1, 2]);
  assert.deepEqual(activity.streak, { current: 3, longest: 3, todayActive: true, activeDays: 4 });
  assert.equal(solveActivity(rows, new Date(+today + 86400000)).streak.current, 3);
  assert.equal(solveActivity(rows, new Date(+today + 172800000)).streak.current, 0);
  const empty = solveActivity([], today);
  assert.equal(empty.streak.longest, 0);
  assert.equal(empty.week.length, 7);
});

test("personal rank is private until publication and computed before filtering to the viewer", async t => {
  const aggregate = t.mock.method(LearningAttempt, "aggregate", async () => []);
  await leaderboard(settings, false, "viewer");
  assert.equal(aggregate.mock.callCount(), 0);
  await leaderboard({ ...settings, showLeaderboardToUsers: true, endAt: new Date(0) }, false, "viewer");
  const stages = aggregate.mock.calls[0].arguments[0];
  const window = stages.at(-3).$setWindowFields;
  assert.deepEqual(window.output.rank, { $sum: 1, window: { documents: ["unbounded", "current"] } });
  assert.deepEqual(window.sortBy, { "best.score": -1, "best.elapsedSeconds": 1, "best.completedAt": 1, _id: 1 });
  assert.deepEqual(stages.at(-2), { $match: { _id: "viewer" } });
  assert.deepEqual(stages.at(-1), { $project: { _id: 0, rank: 1 } });
});

test("calendar uses IST, deduplicates within each bank and counts finished learning activity", async () => {
  const { activityCalendar, solveActivity } = await import("../server/dashboard.js");
  const now = new Date("2026-01-01T18:31:00Z");
  const solve = (problemId, createdAt = now, status = "Accepted") => ({ problemId, createdAt, status });
  const coding = solveActivity([
    solve("a"), solve("a"), solve("b"), solve("c", now, "Failed"),
    solve("a", "2026-01-01T18:29:59Z"), solve("old", "2025-01-30T00:00:00Z"),
    solve("future", "2026-01-03T00:00:00Z"),
  ], now);
  const calendar = activityCalendar(coding, [solve("a"), solve("a")], [
    { completedAt: now }, { completedAt: now, contestKey: "week" }, {},
    { completedAt: "2025-02-01T10:00:00Z" },
  ], now);
  assert.deepEqual(calendar, { today: "2026-01-02", days: [
    { date: "2025-02-01", coding: 0, practice: 0, quizzes: 1, contests: 0 },
    { date: "2026-01-01", coding: 1, practice: 0, quizzes: 0, contests: 0 },
    { date: "2026-01-02", coding: 2, practice: 1, quizzes: 1, contests: 1 },
  ] });
  assert.equal(coding.streak.current, 2);
  assert.deepEqual(activityCalendar(solveActivity([], now), [], [], now).days, []);
});
