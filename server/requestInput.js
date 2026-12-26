const invalid = (message, statusCode = 400) =>
  Object.assign(new Error(message), { statusCode });

export function readBytes(request, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const tooLarge = () => {
      chunks.length = 0;
      reject(invalid("Request body is too large.", 413));
    };
    request.once("error", reject);
    request.once("aborted", () => reject(invalid("Incomplete request body.")));
    if (Number(request.headers?.["content-length"]) > maxBytes) {
      tooLarge();
      request.resume();
      return;
    }
    request.on("data", chunk => {
      if (size > maxBytes) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > maxBytes) tooLarge();
      else chunks.push(bytes);
    });
    request.once("end", () => {
      if (size <= maxBytes) resolve(Buffer.concat(chunks, size));
    });
  });
}

export const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);

function validateTree(value, depth = 0) {
  if (depth > 20) throw invalid("JSON nesting is too deep.");
  if (typeof value === "number" && !Number.isFinite(value)) throw invalid("Invalid number.");
  if (value === null || typeof value !== "object") return;
  for (const key of Object.keys(value)) {
    if (key.startsWith("$") || key.includes(".") || key.includes("\0") ||
        ["__proto__", "constructor", "prototype"].includes(key)) {
      throw invalid("Unsupported JSON field name.");
    }
    validateTree(value[key], depth + 1);
  }
}

export async function readRequestJson(request, maxBytes) {
  const bytes = await readBytes(request, maxBytes);
  let body;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    body = text.trim() ? JSON.parse(text) : {};
  } catch {
    throw invalid("Invalid JSON body.");
  }
  if (!isRecord(body)) throw invalid("Expected a JSON object.");
  validateTree(body);
  return body;
}

export function validateCode(body) {
  for (const key of ["language", "programmingLanguage", "code", "stdin"]) {
    if (key in body && typeof body[key] !== "string") throw invalid("Invalid code or input field.");
  }
}

export function validateProblemFields(body) {
  for (const key of ["title", "slug", "difficulty", "status", "language", "programmingLanguage",
    "description", "notes", "inputFormat", "outputFormat", "constraints", "solution",
    "explanation", "starterCodeTemplate"]) {
    if (key in body && typeof body[key] !== "string") throw invalid("Invalid problem text field.");
  }
  if ("status" in body && !["draft", "published"].includes(body.status.trim())) {
    throw invalid("Status must be draft or published.");
  }
  if ("starterCode" in body && (!isRecord(body.starterCode) ||
      Object.values(body.starterCode).some(value => typeof value !== "string"))) {
    throw invalid("Invalid starter code.");
  }
  if ("tags" in body && typeof body.tags !== "string" &&
      (!Array.isArray(body.tags) || body.tags.some(tag => typeof tag !== "string"))) {
    throw invalid("Tags must be text.");
  }
  if ("hints" in body && (!Array.isArray(body.hints) || body.hints.length > 3 ||
      body.hints.some(hint => typeof hint !== "string" || hint.length > 1000))) {
    throw invalid("Provide up to three hints, each at most 1000 characters.");
  }
  for (const key of ["sampleTestCases", "hiddenTestCases"]) {
    if (!(key in body)) continue;
    if (!Array.isArray(body[key]) || body[key].some(row => !isRecord(row) ||
        ["input", "output", "explanation"].some(field => field in row &&
          !["string", "number"].includes(typeof row[field])))) {
      throw invalid("Invalid test cases.");
    }
  }
}

export function validateProfile(body) {
  for (const key of ["name", "username", "email", "password", "photo"]) {
    if (key in body && typeof body[key] !== "string") throw invalid("Invalid profile text field.");
  }
  for (const key of ["blocked", "dailyChallengeEmailOptIn"]) {
    if (key in body && typeof body[key] !== "boolean") throw invalid("Invalid profile setting.");
  }
  if ("resume" in body && !isRecord(body.resume)) throw invalid("Invalid resume.");
  if ("email" in body && (body.email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(body.email.trim()))) {
    throw invalid("Invalid email address.");
  }
  if ("name" in body && !body.name.trim()) throw invalid("Name is required.");
  if (body.name?.length > 200 || body.username?.length > 100) throw invalid("Profile text is too long.");
}

export function validateQuestion(body) {
  for (const key of ["category", "question", "answer", "section"]) {
    if (key in body && (typeof body[key] !== "string" || !body[key].trim())) {
      throw invalid("Invalid question text field.");
    }
  }
  if ("options" in body && (!Array.isArray(body.options) || body.options.length > 100 ||
      body.options.some(item => typeof item !== "string") ||
      body.options.filter(item => item.trim()).length < 2)) {
    throw invalid("Provide between 2 and 100 text options.");
  }
}

export function objectIds(values) {
  if (!Array.isArray(values) || values.length > 1000 ||
      values.some(id => typeof id !== "string" || !/^[a-f0-9]{24}$/i.test(id))) {
    throw invalid("Expected a list of up to 1000 record IDs.");
  }
  const ids = values.map(id => id.toLowerCase());
  if (new Set(ids).size !== ids.length) throw invalid("Duplicate record ID.");
  return ids;
}

function filterText(value) {
  const text = (value || "").trim();
  if (text.length > 128 || text.includes("\0")) throw invalid("Invalid or oversized search filter.");
  return text;
}

// Only server code supplies regex syntax. Preserve case-insensitive literal matches.
export function literalPattern(value) {
  return filterText(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function problemListParams(params) {
  function number(key, fallback, max) {
    const raw = params.get(key);
    if (raw === null || raw === "") return fallback;
    if (!/^[1-9]\d*$/.test(raw) || Number(raw) > max) throw invalid("Invalid pagination.");
    return Number(raw);
  }
  const page = number("page", 1, 10000);
  const limit = number("limit", 20, 100);
  const query = {};
  const search = literalPattern(params.get("search"));
  const language = literalPattern(params.get("programmingLanguage") || params.get("language"));
  const tag = literalPattern(params.get("tag"));
  if (search) {
    query.$or = ["title", "slug", "tags"].map(key => ({ [key]: { $regex: search, $options: "i" } }));
  }
  if (language) {
    query.$and = [{ $or: ["programmingLanguage", "language"].map(key => ({
      [key]: { $regex: "^" + language + "$", $options: "i" },
    })) }];
  }
  for (const key of ["difficulty", "status"]) {
    const value = filterText(params.get(key));
    if (value) query[key] = value;
  }
  if (tag) query.tags = { $regex: "^" + tag + "$", $options: "i" };
  return { query, page, limit, includeHidden: params.get("includeHidden") === "1" };
}
