import test from "node:test";
import assert from "node:assert/strict";
import { codingTopics } from "../server/dashboard.js";
import { quizPerformance, quizFocus, recommendProblems, suggestPath } from "../server/recommendations.js";
import { Language, Module, PracticeQuestion, PracticeQuestionData, Question } from "../server/db.js";

const query = value => ({ select() { return this; }, sort() { return this; }, lean: async () => value });
const problem = (_id, difficulty = "Easy", tags = ["Arrays"]) => ({ _id, title: _id, difficulty, tags });
const solve = (problemId, date = "2026-12-23") => ({
  problemId, language: "java", status: "Accepted", createdAt: new Date(date),
});
const recommend = data => recommendProblems({ now: new Date("2026-12-24T08:00:00Z"), rows: [], ...data });

test("quiz focus uses latest outcomes per question, including mixed quizzes, excluding contests", async t => {
  const find = t.mock.method(Question, "find", filter => {
    assert.deepEqual(filter.section, { $ne: "contest" });
    assert.ok(!filter._id.$in.includes("contest-only"));
    return query(filter._id.$in.map(_id => ({ _id, category: _id === "html" ? "HTML" : "Java" })));
  });
  const mixed = { category: "__configured_quiz__", itemIds: ["1", "2", "3", "html"], correctIds: ["3"] };
  assert.deepEqual(await quizFocus([
    { contestKey: "monthly", itemIds: ["contest-only"], correctIds: [] }, mixed, mixed,
  ]), { category: "Java", correct: 1, total: 3 });
  assert.equal(await quizFocus([{ itemIds: ["1"], correctIds: ["1"] }, mixed]), null);
  assert.equal(await quizFocus([{ itemIds: ["1", "2"], correctIds: [] }]), null);
  assert.equal(await quizFocus([]), null);
  assert.equal(find.mock.callCount(), 3);
});

test("next practice uses quiz evidence, excludes the daily challenge and prioritizes an unsolved retry", () => {
  const catalogue = [problem("today"), problem("other"), problem("cpp", "Easy", ["C++"])];
  const data = { catalogue, challenge: { id: "today" }, focus: { category: "C++" } };
  assert.equal(recommend(data).next.id, "cpp");
  const failed = { ...solve("other"), status: "Failed" };
  assert.equal(recommend({ ...data, rows: [failed] }).next.id, "other");
  assert.equal(recommend({ ...data, rows: [solve("other"), failed] }).next.id, "cpp");
  assert.equal(recommend({ ...data, rows: [solve("other"), solve("cpp")] }).next, null);
});

test("verified unique solves unlock higher difficulty suggestions without skipping the introductory level", () => {
  const easy = Array.from({ length: 5 }, (_, i) => problem("e" + i));
  const medium = Array.from({ length: 5 }, (_, i) => problem("m" + i, "Medium"));
  const catalogue = [...easy, ...medium, problem("hard", "Hard")];
  const completed = items => items.map(p => solve(p._id));
  assert.equal(recommend({ catalogue, rows: Array(20).fill(solve("e0")) }).next.difficulty, "Easy");
  assert.equal(recommend({ catalogue, rows: completed(easy) }).next.difficulty, "Medium");
  assert.equal(recommend({ catalogue, rows: completed([...easy, ...medium]) }).next.difficulty, "Hard");
  assert.equal(recommend({ catalogue: [problem("hard", "Hard")] }).next, null);
});

test("revision uses the oldest last solve at least seven India calendar days ago", () => {
  const catalogue = [problem("recent"), problem("due"), problem("older")];
  const rows = [solve("recent"), solve("due", "2026-12-17"), solve("older", "2026-12-11"),
    solve("recent", "2026-11-01")];
  assert.equal(recommend({ catalogue, rows }).review.days, 13);
  assert.equal(recommend({ catalogue, rows, challenge: { id: "older" } }).review.days, 7);
  assert.equal(recommend({ catalogue, rows: [rows[0], rows[3]] }).review, null);
});

test("paths favor the quiz topic and respect module order, locked exercises and completed prerequisites", async t => {
  t.mock.method(Language, "find", () => query([
    { _id: "python", name: "Python", slug: "python" }, { _id: "cpp", name: "C++", slug: "cpp" },
  ]));
  t.mock.method(Module, "find", () => query([
    { _id: "intro", languageId: "cpp", title: "Basics" },
    { _id: "advanced", languageId: "cpp", title: "Loops" },
    { _id: "other", languageId: "python", title: "Variables" },
  ]));
  t.mock.method(PracticeQuestion, "find", filter => {
    assert.equal(filter.status, "active");
    return query([{ moduleId: "intro", problemId: "start" }, { moduleId: "advanced", questionId: "premium" },
      { moduleId: "other", problemId: "variables" }]);
  });
  t.mock.method(PracticeQuestionData, "find", filter => {
    assert.equal(filter.status, "published");
    return query(filter.premiumModule.$in.includes("DSA") ? [{ _id: "premium" }] : []);
  });
  const context = { catalogue: [problem("start"), problem("variables")], focus: { category: "C++" },
    modules: [], rows: [] };
  assert.equal((await suggestPath(context)).moduleTitle, "Basics");
  context.rows = [solve("start")];
  assert.equal((await suggestPath(context)).moduleTitle, "Variables");
  context.modules = ["DSA"];
  assert.equal((await suggestPath(context)).moduleTitle, "Loops");
  context.catalogue = [];
  context.rows = [];
  assert.equal(await suggestPath(context), null);
});

test("topic accuracy uses the latest answer, separates mixed quizzes and retains older topics", async t => {
  t.mock.method(Question, "find", filter => {
    assert.deepEqual(filter.section, { $ne: "contest" });
    assert.ok(!filter._id.$in.includes("contest"));
    return query([{ _id: "a", category: "Java" }, { _id: "b", category: "Java" },
      { _id: "c", category: "CSS" }, { _id: "old", category: "HTML" }]);
  });
  const mixed = { category: "__configured_quiz__", itemIds: ["a", "b", "c"], correctIds: ["c"] };
  const results = await quizPerformance([
    { category: "Contest", itemIds: ["contest"], correctIds: [] },
    { category: "Java", itemIds: ["a"], correctIds: ["a"] },
    ...Array(10).fill(mixed),
    { category: "HTML", itemIds: ["old", "deleted"], correctIds: [] },
  ]);
  assert.deepEqual(results.topics, [
    { category: "HTML", correct: 0, total: 1 },
    { category: "Java", correct: 1, total: 2 },
    { category: "CSS", correct: 1, total: 1 },
  ]);
  assert.deepEqual(await quizPerformance([]), { topics: [], focus: null });
});

test("coding coverage counts problems once per normalized tag and links to an accessible unsolved problem", () => {
  const catalogue = [
    problem("done", "Easy", ["Arrays", " arrays ", "Two  pointers", ""]),
    problem("hard", "Hard", ["ARRAYS"]), problem("easy", "Easy", ["arrays"]),
    problem("untagged", "Easy", []),
  ];
  assert.deepEqual(codingTopics(catalogue, [solve("done"), solve("done"), solve("outside")]), [
    { name: "Arrays", solved: 1, total: 3, nextId: "easy" },
    { name: "Two pointers", solved: 1, total: 1, nextId: null },
  ]);
  assert.deepEqual(codingTopics([], []), []);
});
