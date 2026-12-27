// Student programs must never run in the API process or its container.
import { createHash } from "node:crypto";
import { compilerProvider, managedCompilerUrl } from "./environment.js";
const aliases = {
  cpp: ["c++", "cpp"],
  java: ["java"],
  python: ["python", "python3"],
};
export const isSupportedCompilerLanguage = (language) => Object.hasOwn(aliases, language);

const unavailable = "Code execution is temporarily unavailable. Please try again later.";
const failure = (message = unavailable, statusCode = 503) =>
  Object.assign(new Error(message), { statusCode });

// Keep setup details out of HTTP error messages and never log raw fetch errors.
const runnerFailure = diagnostic => Object.assign(failure(), { diagnostic });

function configuration() {
  const provider = compilerProvider(process.env);
  if (provider === "onlinecompiler") {
    const token = process.env.ONLINECOMPILER_API_KEY?.trim();
    const base = process.env.ONLINECOMPILER_API_URL?.trim().replace(/\/+$/, "") || managedCompilerUrl;
    if (base !== managedCompilerUrl) throw runnerFailure("Use the official ONLINECOMPILER_API_URL.");
    if (!token || !/^[!-~]+$/.test(token)) throw runnerFailure("Configure ONLINECOMPILER_API_KEY on the backend.");
    return { provider, base, token };
  }
  const PISTON_API_URL = process.env.PISTON_API_URL?.trim();
  const PISTON_API_TOKEN = process.env.PISTON_API_TOKEN?.trim();
  if (provider !== "piston") {
    throw runnerFailure("Set COMPILER_PROVIDER to onlinecompiler or piston.");
  }
  if (!PISTON_API_URL || !PISTON_API_TOKEN) {
    throw runnerFailure("Set PISTON_API_URL and PISTON_API_TOKEN on the backend. See runner/README.md.");
  }
  if (!/^[a-f0-9]{64}$/i.test(PISTON_API_TOKEN)) {
    throw runnerFailure("PISTON_API_TOKEN must contain 64 hexadecimal characters.");
  }
  const url = URL.parse(PISTON_API_URL);
  if (!url || url.protocol !== "https:" || url.username || url.password ||
      url.search || url.hash) throw runnerFailure("Use an HTTPS PISTON_API_URL without credentials, query or fragment.");
  if (url.pathname === "/") url.pathname = "/api/v2";
  return { provider, base: url.href.replace(/\/+$/, ""), token: PISTON_API_TOKEN };
}

const limited = (seconds, message) => Object.assign(failure(message || (seconds
  ? "Compiler busy. Try again in " + seconds + " seconds."
  : "Compiler execution limit reached. Please try again later."), 429), { retryAfterSeconds: seconds });

async function request(config, path, input) {
  let diagnostic = "Cannot reach the runner. Check DNS, TLS and network access.";
  try {
    const response = await fetch(config.base + path, {
      method: input ? "POST" : "GET",
      headers: {
        Authorization: config.provider === "piston" ? "Bearer " + config.token : config.token,
        "Content-Type": "application/json",
      },
      body: input ? JSON.stringify(input) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(input ? 18000 : 5000),
    });
    diagnostic = "Invalid runner response. Check the configured base path.";
    if (!response.ok || !response.body) {
      if (response.status === 429) {
        const seconds = Number(response.headers.get("retry-after"));
        await response.body?.cancel();
        throw limited(Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined);
      }
      if ([401, 403].includes(response.status)) {
        diagnostic = config.provider === "onlinecompiler" ? "Runner denied access. Check ONLINECOMPILER_API_KEY."
          : "Runner denied access. Check PISTON_API_TOKEN, gateway path and access rules.";
      } else if (!response.ok && response.status !== 404) {
        diagnostic = "Runner returned HTTP " + response.status + ". Check the gateway and Piston service.";
      }
      await response.body?.cancel();
      throw failure();
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 512 * 1024) throw failure();
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"), (_, value) => {
      if (typeof value === "string" && value.includes(config.token)) throw failure();
      return value;
    });
  } catch (error) {
    if (error?.statusCode === 429) throw error;
    // Never relay gateway responses, URLs, credentials or request details.
    throw runnerFailure(error?.name === "TimeoutError" ? "Runner request timed out." : diagnostic);
  }
}

let cache;
async function runtimes(config) {
  if (!cache || cache.provider !== config.provider || cache.base !== config.base || cache.token !== config.token ||
      Date.now() >= cache.expires) {
    const pending = request(config, "/runtimes").then((rows) => {
      if (!Array.isArray(rows)) throw runnerFailure("Expected a Piston-compatible runtime list.");
      const available = rows.filter(row => typeof row?.language === "string" &&
        typeof row.version === "string" && row.version);
      // Recheck sooner while packages are being installed on the runner.
      if (cache?.pending === pending && Object.keys(aliases).some(lang => !resolveRuntime(available, lang))) {
        cache.expires = Date.now() + 5000;
      }
      return available;
    });
    cache = { ...config, expires: Date.now() + 300000, pending };
    pending.catch(() => { if (cache?.pending === pending) cache = null; });
  }
  return cache.pending;
}

const resolveRuntime = (rows, language) => rows.find(row =>
  (language !== "python" || /^3(?:\.|$)/.test(row.version)) &&
  aliases[language].some(name => row.language === name ||
    (Array.isArray(row.aliases) && row.aliases.includes(name))));

export async function verifyCompilerSetup() {
  const config = configuration();
  const rows = await runtimes(config);
  const missing = Object.keys(aliases).filter(lang => !resolveRuntime(rows, lang));
  if (missing.length) throw runnerFailure("Missing compiler runtimes: " + missing.join(", "));
  return { provider: config.provider };
}

export async function checkCompilerStartup() {
  const provider = compilerProvider(process.env);
  if (provider === "onlinecompiler" && !process.env.ONLINECOMPILER_API_KEY?.trim()) {
    return { ready: false, message: "Code execution disabled. Set ONLINECOMPILER_API_KEY on the backend." };
  }
  if (!process.env.PISTON_API_URL && !process.env.PISTON_API_TOKEN && provider === "piston") {
    return { ready: false, message: "Code execution disabled. Configure PISTON_API_URL and PISTON_API_TOKEN to enable it. See runner/README.md." };
  }
  await verifyCompilerSetup();
  return { ready: true, message: provider + " runtimes found. Run npm run compiler:check to verify execution." };
}

function validateStage(stage) {
  if (!stage || typeof stage !== "object" || Array.isArray(stage) ||
      (stage.status != null && !["TO", "OL", "EL", "RE", "SG"].includes(stage.status)) ||
      (stage.signal != null && typeof stage.signal !== "string" && !Number.isInteger(stage.signal)) ||
      (stage.stdout != null && typeof stage.stdout !== "string") ||
      (stage.stderr != null && typeof stage.stderr !== "string") ||
      (stage.code != null && !Number.isInteger(stage.code)) ||
      (stage.code == null && !stage.status && !stage.signal)) {
    throw runnerFailure("Invalid execution stage returned by Piston.");
  }
}

function formatResult(payload, runtime) {
  const compile = payload?.compile;
  const run = payload?.run;
  const failed = stage => stage.code !== 0 || stage.signal || stage.status;
  if (compile != null) validateStage(compile);
  const compileFailed = compile && failed(compile);
  const stage = compileFailed ? compile : run;
  if (!compileFailed) validateStage(run);
  if (!failed(stage) && typeof stage.stdout !== "string") throw failure();

  const errorType = stage.status === "TO" ? "timeout"
    : ["OL", "EL"].includes(stage.status) ? "output-limit"
    : compileFailed ? "compile-time" : failed(stage) ? "run-time" : null;
  const output = [compile?.stdout, compile?.stderr, !compileFailed && run.stdout, !compileFailed && run.stderr]
    .filter(Boolean).join("");
  if (Buffer.byteLength(output) > 64 * 1024) throw failure("Output limit exceeded.", 413);
  return {
    output: output || (errorType ? "Execution failed." : "Code ran successfully with no output."),
    stdout: compileFailed ? "" : run.stdout ?? "",
    stderr: [compile?.stderr, !compileFailed && run.stderr].filter(Boolean).join(""),
    code: stage.code ?? 1,
    signal: stage.signal || null,
    runtime: runtime.language + " " + runtime.version,
    errorType,
  };
}

let active = 0;
const inFlight = new Map();
export async function runCompiledCode({ language, code, stdin = "" }, { scope, reserve } = {}) {
  if (!isSupportedCompilerLanguage(language) || typeof code !== "string" ||
      !code.trim() || typeof stdin !== "string") throw failure("Invalid code or input.", 400);
  if (code.length > 20000 || stdin.length > 5000) throw failure("Code or input is too large.", 413);
  const config = configuration();
  const managed = config.provider === "onlinecompiler";
  if (managed && (code.includes("\0") || stdin.includes("\0"))) throw failure("NUL characters are unsupported.", 400);
  const id = managed && scope && createHash("sha256")
    .update(JSON.stringify([scope, config.token, language, code, stdin])).digest("hex");
  if (id && inFlight.has(id)) return inFlight.get(id);
  const max = Number(process.env.COMPILER_MAX_CONCURRENT || 4);
  if (!Number.isInteger(max) || max < 1 || max > 1000) throw runnerFailure("Invalid COMPILER_MAX_CONCURRENT.");
  if (active >= max) throw limited(1, "Compiler is busy. Please try again shortly.");
  active++;
  const job = execute(config, language, code, stdin, reserve);
  if (id) inFlight.set(id, job);
  try {
    return await job;
  } finally {
    if (id) inFlight.delete(id);
    active--;
  }
}

async function execute(config, language, code, stdin, reserve) {
  const runtime = resolveRuntime(await runtimes(config), language);
  if (!runtime) throw runnerFailure("Missing runtime for " + language);
  const managed = config.provider === "onlinecompiler";
  const input = {
    language: runtime.language,
    version: managed ? "*" : runtime.version,
    files: [{ content: code }],
    stdin,
    run_timeout: 3000,
    run_cpu_time: 3000,
  };
  if (managed) {
    if (reserve) await reserve();
  } else {
    Object.assign(input, {
      compile_timeout: 10000, compile_cpu_time: 10000,
      compile_memory_limit: 512 * 1024 * 1024, run_memory_limit: 256 * 1024 * 1024,
    });
  }
  const payload = await request(config, "/execute", input);
  if (managed && (payload?.compile != null || payload?.message || !payload?.run)) {
    throw runnerFailure("Invalid OnlineCompiler execution response.");
  }
  return formatResult(payload, runtime);
}
