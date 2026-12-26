import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { browserHeaders, mockDatabase } from "./mockDatabase.js";
import { handleApiRequest } from "../server/apiHandler.js";
import { runCompiledCode, verifyCompilerSetup } from "../server/compiler.js";

const sample = { language: "python", code: "print(42)", stdin: "hello" };
const rows = [
  { language: "python", version: "3.12" },
  { language: "c++", version: "12" },
  { language: "java", version: "21" },
];

let sequence = 0;
function setup(t, execute) {
  process.env.COMPILER_PROVIDER = "piston";
  process.env.PISTON_API_URL = "https://runner" + ++sequence + ".invalid/api/v2";
  process.env.PISTON_API_TOKEN = "a".repeat(64);
  return t.mock.method(globalThis, "fetch", async (url, options) =>
    url.endsWith("/runtimes") ? Response.json(rows) : execute(url, options));
}

test("missing configuration, insecure transport and local mode never run code", async t => {
  mockDatabase(t);
  const fetch = setup(t);
  for (const [key, value] of [
    ["PISTON_API_URL", ""], ["PISTON_API_URL", "http://runner.invalid"],
    ["COMPILER_PROVIDER", "local"], ["PISTON_API_TOKEN", ""],
  ]) {
    const original = process.env[key];
    process.env[key] = value;
    await assert.rejects(runCompiledCode(sample), { statusCode: 503 });
    process.env[key] = original;
  }
  delete process.env.PISTON_API_URL;
  const req = Readable.from([Buffer.from(JSON.stringify(sample))]);
  Object.assign(req, { url: "/api/compile", method: "POST", headers: browserHeaders() });
  const res = { setHeader() {}, writeHead(status) { this.status = status; }, end() {} };
  await handleApiRequest(req, res);
  assert.equal(res.status, 503);
  assert.equal(fetch.mock.callCount(), 0);
});

test("requests use only configured HTTPS endpoints with credentials and fixed limits", async t => {
  const fetch = setup(t, () => Response.json({ run: { code: 0, stdout: "42" } }));
  await verifyCompilerSetup();
  for (const language of ["python", "cpp", "java"]) {
    const result = await runCompiledCode({ ...sample, language, run_timeout: 99999 });
    assert.equal(result.stdout, "42");
    assert.equal(result.errorType, null);
  }
  assert.equal(fetch.mock.callCount(), 4);
  for (const { arguments: [url, options] } of fetch.mock.calls) {
    assert.equal(url, process.env.PISTON_API_URL + (options.body ? "/execute" : "/runtimes"));
    assert.equal(options.headers.Authorization, "Bearer " + process.env.PISTON_API_TOKEN);
    assert.equal(options.redirect, "error");
    assert.ok(options.signal);
    if (!options.body) continue;
    const input = JSON.parse(options.body);
    assert.equal(input.run_timeout, 3000);
    assert.equal(input.run_memory_limit, 268435456);
    assert.deepEqual(input.files, [{ content: sample.code }]);
    assert.equal(input.stdin, "hello");
  }
});

test("rejects unsupported languages and oversized inputs before contacting runner", async t => {
  const fetch = setup(t);
  await assert.rejects(runCompiledCode({ ...sample, language: "js" }), { statusCode: 400 });
  await assert.rejects(runCompiledCode({ ...sample, code: "x".repeat(20001) }), { statusCode: 413 });
  await assert.rejects(runCompiledCode({ ...sample, stdin: "x".repeat(5001) }), { statusCode: 413 });
  assert.equal(fetch.mock.callCount(), 0);
});

test("compiler errors, timeouts, output limits and nonzero exits cannot pass", async t => {
  let payload;
  setup(t, () => Response.json(payload));
  for (const [response, expected] of [
    [{ compile: { code: 1, stderr: "error" } }, "compile-time"],
    [{ run: { code: 1, stdout: "42" } }, "run-time"],
    [{ run: { status: "TO", stdout: "42" } }, "timeout"],
    [{ run: { status: "OL", stdout: "42" } }, "output-limit"],
  ]) {
    payload = response;
    assert.equal((await runCompiledCode(sample)).errorType, expected);
  }
});

test("gateway failures and oversized or invalid responses fail closed", async t => {
  let response;
  setup(t, () => response);
  for (response of [
    Response.json({}), Response.json({ run: { status: "XX" } }),
    new Response("sensitive detail", { status: 403 }), new Response("x".repeat(524289)),
    new Response("not JSON"),
  ]) {
    await assert.rejects(runCompiledCode(sample), {
      statusCode: 503, message: "Code execution is temporarily unavailable. Please try again later.",
    });
  }
});

test("four active executions exhaust capacity and failures release slots", async t => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  setup(t, async () => { await waiting; throw new Error("offline"); });
  const jobs = Array.from({length: 4}, () => assert.rejects(runCompiledCode(sample), { statusCode: 503 }));
  await assert.rejects(runCompiledCode(sample), { statusCode: 429 });
  release();
  await Promise.all(jobs);
  await assert.rejects(runCompiledCode(sample), { statusCode: 503 });
});
