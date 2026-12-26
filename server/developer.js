import { Developer, User, Submission, Problem, AssessmentAttempt, JavaCertificate } from "./db.js";
import { isRecord, readRequestJson } from "./requestInput.js";
import { languageSkills, profileActivity, solveActivity } from "./dashboard.js";
import { profileExperience } from "./experience.js";

const reserved = new Set(["admin", "administrator", "support", "help", "staff", "api", "profile",
  "official", "codesniper", "codesnipers", "login", "register", "root", "security", "moderator"]);
const hosts = { github: "github.com", linkedin: "linkedin.com", leetcode: "leetcode.com",
  codechef: "codechef.com", hackerrank: "hackerrank.com", portfolio: "" };
const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
const missing = () => fail("Profile unavailable.", 404);

function text(value = "", max = 100) {
  if (typeof value !== "string" || value.length > max) fail("Invalid text or character limit exceeded.");
  return value.trim();
}

function normalize(value) {
  const handle = text(value, 30).toLowerCase();
  if (!/^[a-z][a-z0-9_-]{2,29}$/.test(handle) || reserved.has(handle)) {
    fail("Choose a non-reserved handle of 3–30 characters, starting with a letter.");
  }
  return handle;
}

function link(value, domain = "") {
  const raw = text(value, 500);
  if (!raw) return "";
  const url = URL.parse(raw);
  if (!url || url.protocol !== "https:" || url.username || url.password ||
      (domain && ![domain, "www." + domain].includes(url.hostname))) {
    fail("Enter an HTTPS link" + (domain ? " on " + domain : "") + ".");
  }
  return url.href;
}

function picture(value) {
  const data = text(value, 250000);
  if (data && !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(data)) fail("Invalid profile image.");
  return data;
}

// Explicit projection on both write and read. No account, resume or session object is serialized.
export function developerFields(input) {
  if (!isRecord(input)) fail("Invalid developer profile.");
  const { projects = [], certificates = [], links = {} } = input;
  if (!Array.isArray(projects) || projects.length > 3 || !isRecord(links)) fail("Invalid projects or links.");
  if (!Array.isArray(certificates) || certificates.length > 30 ||
      certificates.some(id => typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id))) fail("Invalid certificate selection.");
  const year = text(input.year, 4);
  if (year && !/^(19|20)\d{2}$/.test(year)) fail("Enter a four-digit graduation year.");
  return {
    displayName: text(input.displayName, 80), headline: text(input.headline, 120),
    bio: text(input.bio, 600), college: text(input.college, 120), location: text(input.location),
    year, skills: text(input.skills, 240), interests: text(input.interests, 200),
    openToWork: input.openToWork === true, photo: picture(input.photo),
    links: Object.fromEntries(Object.entries(hosts).map(([key, host]) => [key, link(links[key], host)])),
    projects: projects.map(item => {
      if (!isRecord(item) || !text(item.title, 80)) fail("Each project needs a title.");
      return { title: text(item.title, 80), description: text(item.description, 300),
        stack: text(item.stack, 120), repository: link(item.repository, hosts.github),
        demo: link(item.demo), image: picture(item.image) };
    }),
    statistics: input.statistics === true, calendar: input.calendar === true,
    paths: input.paths === true, certificates: [...new Set(certificates)],
  };
}

async function awards(userId, ids) {
  if (!ids.length) return [];
  const certificateId = { $in: ids };
  const [rows, java] = await Promise.all([
    AssessmentAttempt.find({ userId, certificateId, revoked: { $ne: true }, "result.passed": true })
      .select("title certificateId completedAt path").lean(),
    JavaCertificate.findOne({ _id: userId, certificateId }).select("certificateId completedAt").lean(),
  ]);
  if (java) rows.push({ ...java, path: "Java", title: "Java 100 Problems Certificate" });
  return rows.map(row => ({ id: row.certificateId, title: row.title, path: row.path, completedAt: row.completedAt }));
}

async function statistics(userId) {
  const [rows, xp, skills] = await Promise.all([
    Submission.find({ userId, status: "Accepted" }).select("problemId problemSlug status createdAt").lean(),
    profileExperience(userId), languageSkills(userId),
  ]);
  const { unique, streak } = solveActivity(rows);
  const problems = await Problem.find({ _id: { $in: unique.map(row => row.problemId).filter(Boolean) } })
    .select("difficulty").lean();
  const counts = { Easy: 0, Medium: 0, Hard: 0, Unrated: unique.length };
  for (const problem of problems) {
    if (["Easy", "Medium", "Hard"].includes(problem.difficulty)) {
      counts[problem.difficulty]++;
      counts.Unrated--;
    }
  }
  return { solved: unique.length, counts, streak: streak.current, level: xp.level, xp: xp.total, skills };
}

async function projectProfile(userId, handle, input, profilePaths) {
  const { statistics: stats, paths, calendar, certificates, ...fields } = developerFields(input);
  const [summary, learning, activity, items] = await Promise.all([
    stats && statistics(userId), paths && profilePaths(userId), calendar && profileActivity(userId),
    awards(userId, certificates),
  ]);
  return { handle, ...fields, certificates: items,
    ...(summary && { stats: summary }),
    ...(activity && { calendar: activity.calendar }),
    ...(learning && { completedPaths: learning.items.filter(item => item.progress === 100).map(item => item.name) }),
  };
}

const privateRoutes = ["/api/profile/developer", "/api/profile/preview", "/api/profile/public-settings",
  "/api/profile/username-availability"];

export async function handleDeveloper(request, response, url, { sendJson, requireStudent, profilePaths }) {
  const { pathname, searchParams } = url;
  const send = value => { sendJson(response, 200, value); return true; };
  const get = request.method === "GET";
  const visitor = pathname.match(/^\/api\/public\/profiles\/([a-z0-9_-]{3,30})$/i);
  if (get && visitor) {
    const doc = await Developer.findOne({ handle: visitor[1].toLowerCase(), published: true }).lean();
    if (!doc || !await User.exists({ _id: doc._id, blocked: { $ne: true } })) missing();
    if (searchParams.get("meta") === "1") return send({ handle: doc.handle,
      displayName: doc.fields.displayName, headline: doc.fields.headline });
    return send(await projectProfile(doc._id, doc.handle, doc.fields, profilePaths));
  }
  if (!privateRoutes.includes(pathname)) return false;
  const user = await requireStudent(request, response);
  if (!user) return true;
  const _id = user._id;
  if (get && pathname.endsWith("/username-availability")) {
    const handle = normalize(searchParams.get("handle") || "");
    return send({ handle, available: !await Developer.exists({ handle, _id: { $ne: _id } }) });
  }
  const doc = await Developer.findById(_id).lean();
  const owner = row => ({ account: String(_id), handle: row?.handle || "", published: !!row?.published,
    revision: row?.revision || 0, fields: row?.fields || developerFields({ statistics: true }) });
  if (get && pathname.endsWith("/developer")) return send(owner(doc));
  if (get && pathname.endsWith("/preview")) {
    if (!doc) missing();
    return send(await projectProfile(_id, doc.handle, doc.fields, profilePaths));
  }
  const preview = request.method === "POST" && pathname.endsWith("/preview");
  const settings = pathname.endsWith("/public-settings");
  if (!preview && !(request.method === "PATCH" && (settings || pathname.endsWith("/developer")))) {
    fail("Method unavailable.", 405);
  }
  const body = await readRequestJson(request, 1200000);
  if (body.account !== String(_id)) fail("Session changed. Reload your profile.", 409);
  const conflict = () => fail("Profile changed. Reload before saving.", 409);
  if (body.revision !== (doc?.revision || 0)) conflict();
  const handle = settings ? doc?.handle : normalize(body.handle);
  if (settings && (!doc || typeof body.published !== "boolean")) fail("Save your profile first.");
  if (doc?.published && doc.handle !== handle) fail("Unpublish before changing your handle.");
  const fields = settings ? doc.fields : developerFields(body.fields);
  if (preview) return send(await projectProfile(_id, handle, fields, profilePaths));
  const updates = { handle, fields, revision: body.revision + 1,
    published: settings ? body.published : !!doc?.published };
  try {
    if (!doc) return send(owner(await Developer.create({ _id, ...updates })));
    const saved = await Developer.findOneAndUpdate({ _id, revision: body.revision },
      { $set: updates }, { new: true }).lean();
    if (!saved) conflict();
    return send(owner(saved));
  } catch (error) {
    if (error.code !== 11000) throw error;
    if (error.keyPattern?._id) conflict();
    fail("This public handle is already taken.", 409);
  }
}
