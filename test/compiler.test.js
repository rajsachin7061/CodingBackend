import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { browserHeaders, mockDatabase } from "./mockDatabase.js";
import { handleApiRequest } from "../server/apiHandler.js";
import { checkCompilerStartup, runCompiledCode, verifyCompilerSetup } from "../server/compiler.js";

const sample = { language: "python", code: "print(42)", stdin: "hello" };
const endpoint = "https://api.onlinecompiler.io/api/v2/piston";
const rows = [
  { language: "python", version: "3.12" },
  { language: "c++", version: "12" },
  { language: "java", version: "21" },
];

let sequence = 0;
function managed(t, execute) {
  Object.assign(process.env, { COMPILER_PROVIDER: "onlinecompiler",
    ONLINECOMPILER_API_URL: endpoint, ONLINECOMPILER_API_KEY: "mock.key-" + ++sequence });
  return t.mock.method(globalThis, "fetch", async (url, options) =>
    url.endsWith("/runtimes") ? Response.json(rows) : execute(url, options));
}

test("managed requests discover once, use a raw key and omit ignored limits", async t => {
  const fetch = managed(t, () => Response.json({ run: { code: 0, stdout: "42", stderr: "warning" } }));
  assert.equal((await verifyCompilerSetup()).provider, "onlinecompiler");
  for (const language of ["python", "java", "cpp"]) {
    const result = await runCompiledCode({ ...sample, language });
    assert.equal(result.stdout, "42");
    assert.equal(result.stderr, "warning");
    assert.equal(result.errorType, null);
  }
  assert.equal(fetch.mock.callCount(), 4);
  for (const [index, call] of fetch.mock.calls.entries()) {
    const [url, options] = call.arguments;
    assert.equal(url, endpoint + (index ? "/execute" : "/runtimes"));
    assert.equal(options.headers.Authorization, process.env.ONLINECOMPILER_API_KEY);
    assert.equal(options.redirect, "error");
    assert.ok(options.signal);
    if (index) assert.deepEqual(JSON.parse(options.body), {
      language: ["", "python", "java", "c++"][index], version: "*", files: [{ content: sample.code }],
      stdin: sample.stdin, run_timeout: 3000, run_cpu_time: 3000,
    });
  }
});

test("managed provider never falls back or sends credentials to another origin", async t => {
  const fetch = managed(t);
  process.env.ONLINECOMPILER_API_URL = "https://other.invalid";
  await assert.rejects(runCompiledCode(sample), { statusCode: 503 });
  process.env.ONLINECOMPILER_API_URL = endpoint;
  delete process.env.ONLINECOMPILER_API_KEY;
  assert.equal((await checkCompilerStartup()).ready, false);
  await assert.rejects(runCompiledCode(sample), { statusCode: 503 });
  assert.equal(fetch.mock.callCount(), 0);
});

test("managed compiler and runtime failures share the documented run stage", async t => {
  let run;
  managed(t, () => Response.json({ run }));
  for (const [stage, expected] of [
    [{ code: 1, stderr: "Main.java: syntax error", status: "RE" }, "run-time"],
    [{ code: 2, stderr: "exception" }, "run-time"],
    [{ code: null, status: "TO" }, "timeout"],
    [{ code: 153, status: "OL", signal: 25 }, "output-limit"],
  ]) {
    run = stage;
    const result = await runCompiledCode(sample);
    assert.equal(result.errorType, expected);
    if (stage.stderr) assert.equal(result.output, stage.stderr);
  }
});

test("managed auth failures, provider timeouts and outages cannot pass or expose details", async t => {
  let respond;
  managed(t, () => respond());
  for (respond of [
    () => new Response("private detail", { status: 401 }),
    () => new Response("private detail", { status: 502 }),
    () => { throw new DOMException("private detail", "TimeoutError"); },
    () => Response.json({ run: { status: "XX", code: 0, stdout: "42" } }),
    () => Response.json({ run: { code: 0, stdout: process.env.ONLINECOMPILER_API_KEY } }),
  ]) {
    await assert.rejects(runCompiledCode(sample), error =>
      error.statusCode === 503 && !/private detail|mock.key/.test(error.message + error.diagnostic));
  }
});

test("only identical concurrent managed jobs in the same scope share one execution", async t => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const fetch = managed(t, async () => { await pending; return Response.json({ run: { code: 0, stdout: "42" } }); });
  process.env.COMPILER_MAX_CONCURRENT = "1";
  t.after(() => { delete process.env.COMPILER_MAX_CONCURRENT; });
  const options = { scope: "alice", reserve: t.mock.fn() };
  const jobs = [runCompiledCode(sample, options), runCompiledCode(sample, options)];
  await assert.rejects(runCompiledCode(sample, { scope: "bob" }), { statusCode: 429 });
  await assert.rejects(runCompiledCode({ ...sample, stdin: "different" }, options), { statusCode: 429 });
  release();
  await Promise.all(jobs);
  assert.equal(options.reserve.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 2);
  await runCompiledCode(sample, options);
  assert.equal(options.reserve.mock.callCount(), 2);
});
function setup(t, execute) {
  process.env.COMPILER_PROVIDER = "piston";
  process.env.PISTON_API_URL = "https://runner" + ++sequence + ".invalid/api/v2";
  process.env.PISTON_API_TOKEN = "a".repeat(64);
  return t.mock.method(globalThis, "fetch", async (url, options) =>
    url.endsWith("/runtimes") ? Response.json(rows) : execute(url, options));
}

test("unconfigured startup is explicit and the compiler check still fails", async t => {
  const fetch = setup(t);
  delete process.env.PISTON_API_URL;
  delete process.env.PISTON_API_TOKEN;
  const state = await checkCompilerStartup();
  assert.equal(state.ready, false);
  assert.match(state.message, /PISTON_API_URL and PISTON_API_TOKEN/);
  await assert.rejects(verifyCompilerSetup(), { statusCode: 503 });
  assert.equal(fetch.mock.callCount(), 0);
});

test("startup distinguishes rejected credentials, invalid paths and missing runtimes", async t => {
  const fetch = setup(t);
  for (const [response, expected] of [
    [new Response("sensitive", { status: 403 }), /denied access/],
    [new Response("sensitive", { status: 404 }), /base path/],
    [Response.json(rows.slice(1)), /Missing compiler runtimes: python/],
  ]) {
    process.env.PISTON_API_URL = "https://runner" + ++sequence + ".invalid/api/v2";
    fetch.mock.mockImplementation(async () => response);
    await assert.rejects(checkCompilerStartup(), error => {
      assert.match(error.diagnostic, expected);
      assert.doesNotMatch(error.diagnostic, /sensitive|https:|a{64}/);
      return true;
    });
  }
  fetch.mock.mockImplementation(async () => Response.json(rows));
  process.env.PISTON_API_URL = "https://runner" + ++sequence + ".invalid/api/v2";
  assert.equal((await checkCompilerStartup()).ready, true);
});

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

test("a gateway origin defaults to /api/v2 and Python 3 wins over Python 2", async t => {
  const fetch = setup(t);
  process.env.PISTON_API_URL = "https://gateway.invalid/";
  process.env.PISTON_API_TOKEN += " ";
  fetch.mock.mockImplementation(async url => url.endsWith("/runtimes")
    ? Response.json([{ language: "python", version: "2.7" }, ...rows])
    : Response.json({ run: { code: 0, stdout: "42" } }));
  assert.equal((await runCompiledCode(sample)).runtime, "python 3.12");
  const [url, options] = fetch.mock.calls[1].arguments;
  assert.equal(url, "https://gateway.invalid/api/v2/execute");
  assert.equal(options.headers.Authorization, "Bearer " + "a".repeat(64));
  assert.equal(JSON.parse(options.body).version, "3.12");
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
    Response.json({ run: { code: 0, stdout: "42", stderr: {} } }),
    Response.json({ compile: { code: 0, stderr: [] }, run: { code: 0, stdout: "42" } }),
    Response.json({ run: { code: 0, stdout: "42", signal: {} } }),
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
