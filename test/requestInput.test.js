import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { browserHeaders, mockDatabase } from "./mockDatabase.js";
import { handleApiRequest } from "../server/apiHandler.js";
import { AuthSession, Language, Problem, PracticeQuestionData, PracticeQuestion, User } from "../server/db.js";
import { readRequestJson, literalPattern, objectIds, validateProblemFields, validateQuestion } from "../server/requestInput.js";

const id = "a".repeat(24);
const second = "b".repeat(24);
function setup(t) {
  mockDatabase(t);
  t.mock.method(AuthSession, "findOne", () => ({ lean: async () => ({ role: "admin" }) }));
}

async function call(method, url, body = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  Object.assign(req, { method, url, headers: browserHeaders("admin", "t".repeat(43)) });
  const res = { setHeader() {}, writeHead(status) { this.status = status; },
    end(raw) { this.data = JSON.parse(raw); } };
  await handleApiRequest(req, res);
  return res;
}

test("JSON parser rejects invalid shapes, unsafe field names, excessive depth and invalid UTF-8", async () => {
  const nested = Array.from({ length: 22 }).reduce(value => ({ nested: value }), {});
  for (const raw of ["null", "[]", "true", "{", '{"value":1e500}', '{"resume":{"a.b":1}}',
    '{"nested":[{"$field":1}]}', '{"__proto__":{}}', '{"item":{"constructor":1}}',
    JSON.stringify(nested), Buffer.from([123, 34, 255, 34, 58, 49, 125])]) {
    await assert.rejects(readRequestJson(Readable.from([raw])), { statusCode: 400 });
  }
  const example = { code: "console.log('$field')", name: "किरण" };
  const bytes = Buffer.from(JSON.stringify(example));
  const read = max => readRequestJson(Readable.from([bytes.subarray(0, -3), bytes.subarray(-3)]), max);
  assert.deepEqual(await read(bytes.length), example);
  await assert.rejects(read(bytes.length - 1), { statusCode: 413 });
});

test("literal matching escapes punctuation without modifying normal terms", () => {
  for (const value of ["C++", "a.b", "arrays [1]", "Node.js", "(A|B)", "cost $5"]) {
    assert.ok(new RegExp("^" + literalPattern(value) + "$").test(value));
  }
  assert.equal(new RegExp(literalPattern("a.b")).test("axb"), false);
});

test("both list endpoints use literal search, exact tags and bounded pagination", async t => {
  setup(t);
  for (const [model, path] of [[Problem, "/api/problems"], [PracticeQuestionData, "/api/practice-question-data"]]) {
    const query = { sort() { return this; }, skip() { return this; }, limit() { return this; }, lean: async () => [] };
    const find = t.mock.method(model, "find", () => query);
    t.mock.method(model, "countDocuments", async () => 0);
    for (const filter of ["page=abc", "page=0", "limit=101", "limit=1.5", "search=" + "a".repeat(129)]) {
      assert.equal((await call("GET", path + "?" + filter)).status, 400);
    }
    assert.equal(find.mock.callCount(), 0);
    const result = await call("GET", path + "?search=a.b&tag=C%2B%2B&language=C%2B%2B&page=2&limit=10");
    assert.equal(result.status, 200);
    assert.equal(result.data.page, 2);
    const filter = find.mock.calls[0].arguments[0];
    assert.equal(filter.$or[0].title.$regex, "a\\.b");
    assert.equal(filter.tags.$regex, "^C\\+\\+$");
    assert.equal(filter.$and[0].$or[0].programmingLanguage.$regex, filter.tags.$regex);
  }
});

test("profile and premium requests reject invalid or oversized input before writes", async t => {
  setup(t);
  const write = t.mock.method(User, "findByIdAndUpdate", async () => null);
  for (const body of [{ name: [] }, { blocked: "false" }, { resume: [] }, { photo: {} },
    { username: 12 }, { resume: { "dot.key": true } }]) {
    assert.equal((await call("PATCH", "/api/users/" + id, body)).status, 400);
  }
  assert.equal(write.mock.callCount(), 0);
  assert.equal((await call("PATCH", "/api/premium/admin/plans/DSA", { features: ["a".repeat(65536)] })).status, 413);
  assert.equal((await call("POST", "/api/questions", { question: "a".repeat(1024 * 1024) })).status, 413);
  assert.equal((await call("GET", "/api/problems/%ZZ")).status, 400);
});

test("reordering validates the entire batch before writes and scopes question updates to the module", async t => {
  setup(t);
  const write = t.mock.method(Language, "findByIdAndUpdate", async () => null);
  for (const orderedIds of [[id, null], [id, id.toUpperCase()], [id, {}], [id, "invalid"]]) {
    assert.equal((await call("PUT", "/api/languages/reorder", { orderedIds })).status, 400);
  }
  assert.equal(write.mock.callCount(), 0);
  const update = t.mock.method(PracticeQuestion, "updateOne", async () => ({ matchedCount: 1 }));
  const res = await call("PUT", "/api/modules/" + id + "/questions/reorder", { orderedIds: [second] });
  assert.equal(res.status, 200);
  assert.deepEqual(update.mock.calls[0].arguments[0], { _id: second, moduleId: id });
  assert.throws(() => objectIds(new Array(1001).fill(id)), { statusCode: 400 });
});

test("incorrect problem and quiz types are rejected instead of silently converted", () => {
  for (const body of [{ status: "unknown" }, { title: [] }, { starterCode: [] }, { hiddenTestCases: [{}, null] }]) {
    assert.throws(() => validateProblemFields(body), { statusCode: 400 });
  }
  assert.throws(() => validateQuestion({ options: ["one", " "] }), { statusCode: 400 });
  validateProblemFields({ status: "draft", tags: ["C++"], starterCode: { cpp: "int main(){}" } });
});

test("numeric zero survives saving public and hidden test cases", async t => {
  setup(t);
  t.mock.method(Problem, "findOne", () => ({ select: async () => null }));
  const create = t.mock.method(Problem, "create", async payload => ({ ...payload, _id: id }));
  const cases = [{ input: 0, output: 0 }];
  const result = await call("POST", "/api/problems", {
    title: "Zero", difficulty: "Easy", sampleTestCases: cases, hiddenTestCases: cases,
  });
  assert.equal(result.status, 201);
  for (const field of ["sampleTestCases", "hiddenTestCases"]) {
    assert.deepEqual(create.mock.calls[0].arguments[0][field], [{ input: "0", output: "0", explanation: "" }]);
  }
});

test("author hints keep optional stage positions and validate type, length and count", async t => {
  setup(t);
  t.mock.method(Problem, "findOne", () => ({ select: async () => null }));
  const create = t.mock.method(Problem, "create", async payload => ({ ...payload, _id: id }));
  const body = { title: "Count", difficulty: "Easy" };
  for (const hints of ["text", [42], ["x".repeat(1001)], ["1", "2", "3", "4"]]) {
    assert.equal((await call("POST", "/api/problems", { ...body, hints })).status, 400);
  }
  assert.equal(create.mock.callCount(), 0);
  const result = await call("POST", "/api/problems", { ...body, hints: ["", "  Think, then trace. ", ""] });
  assert.equal(result.status, 201);
  assert.deepEqual(result.data.problem.hints, ["", "Think, then trace.", ""]);
  assert.deepEqual(create.mock.calls[0].arguments[0].hints, result.data.problem.hints);
});
