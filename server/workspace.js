import { Workspace, Language, Module, Problem, PracticeQuestionData } from "./db.js";
import { hasPremiumAccess } from "./premiumAccess.js";
import { isRecord, readRequestJson } from "./requestInput.js";

const languages = new Set(["javascript", "python", "java", "cpp", "html", "css"]);

async function describe(source, target, userId) {
  if (source === "compiler") return { title: "Code compiler", path: "/compiler" };
  if (source === "module") {
    const module = await Module.findById(target).select("languageId title moduleType").lean();
    if (!module || module.moduleType === "final_assessment") return null;
    const language = await Language.findById(module.languageId).select("slug name").lean();
    return language && { title: language.name + " · " + module.title,
      path: "/practice/" + encodeURIComponent(language.slug) + "/modules/" + target };
  }
  const model = source === "practice" ? PracticeQuestionData : Problem;
  const item = await model.findOne({ _id: target, status: "published" }).select("premiumModule title").lean();
  if (!item || (item.premiumModule && !await hasPremiumAccess(userId, item.premiumModule))) return null;
  return { title: item.title, path: (source === "practice" ? "/practice-question/" : "/problem/") + target };
}

async function recent(userId, sources) {
  const row = await Workspace.findOne({ userId, source: { $in: sources } })
    .sort({ openedAt: -1, _id: -1 }).select("source target language openedAt").lean();
  if (!row) return null;
  const link = await describe(row.source, row.target, userId);
  return link && { ...link, source: row.source, language: row.language, openedAt: row.openedAt };
}

function validSave({ revision, language, changes }) {
  if (!Number.isSafeInteger(revision) || revision < 0 || !languages.has(language) || !isRecord(changes)) return false;
  return Object.entries(changes).every(([key, draft]) =>
    languages.has(key) && isRecord(draft) &&
    Object.keys(draft).every(field => field === "code" || field === "stdin") &&
    typeof draft.code === "string" && draft.code.length <= 131072 &&
    typeof draft.stdin === "string" && draft.stdin.length <= 20000);
}

export async function handleWorkspace(request, response, path, userId, sendJson) {
  const reply = (status, body) => { sendJson(response, status, body); return true; };
  if (path === "/api/learning/resume" && request.method === "GET") {
    const items = await Promise.all([
      recent(userId, ["problem", "practice"]), recent(userId, ["module"]), recent(userId, ["compiler"]),
    ]);
    return reply(200, { account: String(userId), items: items.filter(Boolean).sort((a, b) => b.openedAt - a.openedAt) });
  }
  const match = path.match(/^\/api\/learning\/workspace\/(problem|practice|module|compiler)\/([a-f0-9]{24}|editor)$/);
  if (!match) return false;
  const [, source, target] = match;
  const opening = request.method === "POST";
  if ((source === "compiler") !== (target === "editor") ||
      (!opening && (request.method !== "PUT" || source === "module"))) {
    return reply(400, { message: "Invalid workspace request." });
  }
  const body = await readRequestJson(request, opening ? 1024 : 1024 * 1024);
  // This is a stale-tab check only. Ownership always comes from the verified session.
  if (body.account !== String(userId)) return reply(403, { message: "Account changed. Reload the page." });
  if (!opening && !validSave(body)) return reply(400, { message: "Invalid or oversized draft." });
  if (!await describe(source, target, userId)) return reply(404, { message: "Workspace unavailable." });

  const key = { userId, source, target };
  if (opening) {
    const row = await Workspace.findOneAndUpdate(key, { $currentDate: { openedAt: true } },
      { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
    return reply(200, { revision: row.revision, language: row.language, drafts: row.drafts || {} });
  }
  const fields = { language: body.language };
  for (const [name, draft] of Object.entries(body.changes)) fields["drafts." + name] = draft;
  const result = await Workspace.updateOne({ ...key, revision: body.revision },
    { $set: fields, $inc: { revision: 1 } });
  if (!result.matchedCount) return reply(409, { message: "A newer draft exists. Copy your edits before reloading." });
  return reply(200, { revision: body.revision + 1 });
}
