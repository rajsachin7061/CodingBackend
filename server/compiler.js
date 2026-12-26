// Student programs must never run in the API process or its container.
const aliases = {
  cpp: ["c++", "cpp"],
  java: ["java"],
  python: ["python", "python3"],
};
export const isSupportedCompilerLanguage = (language) => Object.hasOwn(aliases, language);

const unavailable = "Code execution is temporarily unavailable. Please try again later.";
const failure = (message = unavailable, statusCode = 503) =>
  Object.assign(new Error(message), { statusCode });

function configuration() {
  const { COMPILER_PROVIDER = "piston", PISTON_API_URL, PISTON_API_TOKEN } = process.env;
  if (COMPILER_PROVIDER.trim().toLowerCase() !== "piston" ||
      !PISTON_API_URL || !/^[a-f0-9]{64}$/i.test(PISTON_API_TOKEN || "")) {
    throw failure();
  }
  const url = URL.parse(PISTON_API_URL);
  if (!url || url.protocol !== "https:" || url.username || url.password ||
      url.search || url.hash) throw failure();
  return { base: url.href.replace(/\/+$/, ""), token: PISTON_API_TOKEN };
}

async function request(config, path, input) {
  try {
    const response = await fetch(config.base + path, {
      method: input ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + config.token,
        "Content-Type": "application/json",
      },
      body: input ? JSON.stringify(input) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(input ? 18000 : 5000),
    });
    if (!response.ok || !response.body) {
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
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    // Never relay gateway responses, URLs, credentials or request details.
    throw failure();
  }
}

let cache;
async function runtimes(config) {
  if (!cache || cache.base !== config.base || cache.token !== config.token ||
      Date.now() >= cache.expires) {
    const pending = request(config, "/runtimes").then((rows) => {
      if (!Array.isArray(rows)) throw failure();
      return rows.filter(row => typeof row?.language === "string" &&
        typeof row.version === "string" && row.version);
    });
    cache = { ...config, expires: Date.now() + 300000, pending };
    pending.catch(() => { if (cache?.pending === pending) cache = null; });
  }
  return cache.pending;
}

const resolveRuntime = (rows, language) => rows.find(row =>
  aliases[language].some(name => row.language === name ||
    (Array.isArray(row.aliases) && row.aliases.includes(name))));

export async function verifyCompilerSetup() {
  const rows = await runtimes(configuration());
  const missing = Object.keys(aliases).filter(lang => !resolveRuntime(rows, lang));
  if (missing.length) throw failure("Missing compiler runtimes: " + missing.join(", "));
  return { provider: "piston" };
}

function formatResult(payload, runtime) {
  const compile = payload?.compile;
  const run = payload?.run;
  const failed = stage => stage.code !== 0 || stage.signal || stage.status;
  const compileFailed = compile && failed(compile);
  const stage = compileFailed ? compile : run;
  if (!stage || typeof stage !== "object" || stage.status === "XX" ||
      (stage.stdout != null && typeof stage.stdout !== "string") ||
      (!Number.isInteger(stage.code) && !stage.status && !stage.signal) ||
      (!failed(stage) && typeof stage.stdout !== "string")) throw failure();

  const errorType = stage.status === "TO" ? "timeout"
    : ["OL", "EL"].includes(stage.status) ? "output-limit"
    : compileFailed ? "compile-time" : failed(stage) ? "run-time" : null;
  const output = [compile?.stdout, compile?.stderr, run?.stdout, run?.stderr]
    .filter(Boolean).join("");
  if (Buffer.byteLength(output) > 64 * 1024) throw failure("Output limit exceeded.", 413);
  return {
    output: output || (errorType ? "Execution failed." : "Code ran successfully with no output."),
    stdout: run?.stdout ?? "",
    code: stage.code ?? 1,
    signal: stage.signal || null,
    runtime: runtime.language + " " + runtime.version,
    errorType,
  };
}

let active = 0;
export async function runCompiledCode({ language, code, stdin = "" }) {
  if (!isSupportedCompilerLanguage(language) || typeof code !== "string" ||
      !code.trim() || typeof stdin !== "string") throw failure("Invalid code or input.", 400);
  if (code.length > 20000 || stdin.length > 5000) throw failure("Code or input is too large.", 413);
  const config = configuration();
  if (active >= 4) throw failure("Compiler is busy. Please try again shortly.", 429);
  active++;
  try {
    const runtime = resolveRuntime(await runtimes(config), language);
    if (!runtime) throw failure();
    const payload = await request(config, "/execute", {
      language: runtime.language,
      version: runtime.version,
      files: [{ content: code }],
      stdin,
      compile_timeout: 10000,
      run_timeout: 3000,
      compile_cpu_time: 10000,
      run_cpu_time: 3000,
      compile_memory_limit: 512 * 1024 * 1024,
      run_memory_limit: 256 * 1024 * 1024,
    });
    return formatResult(payload, runtime);
  } finally {
    active--;
  }
}
