import { createHash, randomUUID } from "node:crypto";
import { RateWindow } from "./db.js";
import { getRequestIdentity, getActiveEntitlements } from "./premiumAccess.js";
import { requestPeer } from "./requestPeer.js";

const minute = 60_000;
const day = 1440 * minute;
const webhooks = new Set(["/api/premium/webhook", "/api/email/resend-webhook"]);
const loginAliases = new Set(["/api/admin/login", "/api/premium/admin/login"]);
const deniedPeers = new Map();

export class RateLimitError extends Error {
  constructor(ms) {
    const seconds = Math.max(1, Math.ceil(ms / 1000));
    const wait = seconds < 60 ? seconds + (seconds === 1 ? " second" : " seconds")
      : seconds <= 60 ? "1 minute" : Math.ceil(seconds / 60) + " minutes";
    super("Too many requests. Try again in " + wait + ".");
    this.retryAfterSeconds = seconds;
  }
}

export class RateStoreUnavailable extends Error {
  constructor() {
    super("Request protection is temporarily unavailable. Please try again shortly.");
  }
}

// One atomic reservation per bucket. A full bucket fails the filter and the
// unique _id rejects the upsert, including when several instances race.
const bucketId = (scope, subject) => createHash("sha256").update(JSON.stringify([scope, subject])).digest("hex");

// Reserve before each provider POST, including every hidden case. A lost response
// may still have been billed, so reservations are never refunded automatically.
export async function reserveManagedExecution() {
  const perMinute = Number(process.env.ONLINECOMPILER_PER_MINUTE || 60);
  const perMonth = Number(process.env.ONLINECOMPILER_PER_MONTH || 100000);
  if (!Number.isSafeInteger(perMinute) || perMinute < 1 || perMinute > 10000 ||
      !Number.isSafeInteger(perMonth) || perMonth < 1) throw new RateStoreUnavailable();
  const now = new Date();
  const expiresAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  await reserve("onlinecompiler-minute", "shared", perMinute);
  try {
    await RateWindow.collection.updateOne({
      _id: bucketId("onlinecompiler-month", expiresAt.toISOString()), count: { $lt: perMonth },
    }, { $inc: { count: 1 }, $set: { expiresAt } }, { upsert: true });
  } catch (error) {
    if (error.code === 11000) throw new RateLimitError(expiresAt - now);
    throw new RateStoreUnavailable();
  }
}

export async function reserve(scope, subject, count, duration = minute, refundable = false) {
  const _id = bucketId(scope, subject);
  const now = Date.now();
  const last = "hits." + (count - 1) + ".at";
  const hit = { at: new Date(now) };
  if (refundable) hit.id = randomUUID();
  try {
    await RateWindow.collection.updateOne({
      _id, $or: [{ [last]: { $exists: false } }, { [last]: { $lte: new Date(now - duration) } }],
    }, {
      $push: { hits: { $each: [hit], $sort: { at: -1 }, $slice: count } },
      $max: { expiresAt: new Date(now + duration) },
    }, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw new RateStoreUnavailable();
    const row = await RateWindow.collection.findOne({ _id }, { projection: { hits: { $slice: [count - 1, 1] } } })
      .catch(() => { throw new RateStoreUnavailable(); });
    const oldest = row?.hits?.[0]?.at;
    throw new RateLimitError(oldest ? +oldest + duration - now : 1000);
  }

  if (refundable) return async () => {
    // Remove only this request. Other failed or concurrent attempts still count.
    try {
      await RateWindow.collection.updateOne({ _id }, { $pull: { hits: { id: hit.id } } });
    } catch {
      // The reservation expires normally if releasing it fails.
      console.warn("Could not release a rate limit reservation.");
    }
  };
}

export const reserveLogin = email => reserve("login-account", email.trim().toLowerCase(), 5, 15 * minute, true);
export const reserveAdminLogin = request => reserve("admin-login", requestPeer(request), 5, 15 * minute, true);

async function actor(request, peer) {
  const identity = await getRequestIdentity(request);
  return identity?.role === "user" ? "user:" + identity.userId : "peer:" + peer;
}

function dailyLimit(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 && number <= 1000 ? number : fallback;
}

async function mentorPolicy(request) {
  const identity = await getRequestIdentity(request);
  const userId = identity?.role === "user" && identity.userId;
  const grants = userId ? await getActiveEntitlements(userId) : [];
  const free = dailyLimit(process.env.AI_DAILY_REQUEST_LIMIT, 5);
  const premiumLimit = Math.max(free, dailyLimit(process.env.AI_PREMIUM_DAILY_REQUEST_LIMIT, 25));
  const premium = grants.length > 0;
  const expiry = Math.max(...grants.map(row => row.expiresAt ? +new Date(row.expiresAt) : Infinity));
  return {
    subject: userId ? "user:" + userId : "peer:" + requestPeer(request),
    premium, premiumLimit, limit: premium ? premiumLimit : free,
    recheckAfterMs: Number.isFinite(expiry) ? Math.max(0, expiry - Date.now()) : null,
  };
}

export async function mentorAccess(request) {
  const { subject, ...policy } = await mentorPolicy(request);
  const row = await RateWindow.collection.findOne({ _id: bucketId("ai-day", subject) },
    { projection: { "hits.at": 1 } });
  const used = row?.hits.filter(hit => +hit.at > Date.now() - day).length || 0;
  return { ...policy, remaining: Math.max(0, policy.limit - used) };
}

// Cache only denials. MongoDB still decides every admission across instances.
async function generalLimit(peer) {
  const now = Date.now();
  const cached = deniedPeers.get(peer);
  if (cached && cached.checkAt > now) throw new RateLimitError(cached.retryAt - now);
  deniedPeers.delete(peer);
  try {
    await reserve("general", peer, 100);
  } catch (error) {
    if (error instanceof RateLimitError) {
      if (deniedPeers.size >= 4096) deniedPeers.delete(deniedPeers.keys().next().value);
      const retryAt = now + error.retryAfterSeconds * 1000;
      deniedPeers.set(peer, { retryAt, checkAt: Math.min(retryAt, now + 5000) });
    }
    throw error;
  }
}

export async function limitApiRequest(request, path) {
  const peer = requestPeer(request);
  const post = request.method === "POST";
  // Provider routes retain their existing signature checks. They cannot use up
  // the quota for interactive API requests or each other's quota.
  if (post && webhooks.has(path)) return reserve(path, peer, 300);
  await generalLimit(peer);
  if (!post) return;
  if (path === "/api/auth/login" || loginAliases.has(path)) {
    return reserve(path === "/api/auth/login" ? "login-ip" : "admin-login-ip", peer, 20, 15 * minute);
  }
  if (path === "/api/users") return reserve("registration", peer, 5, 60 * minute);

  if (/^\/api\/assessments\/[a-f0-9]{24}\/start$/.test(path)) {
    return reserve("assessment-start", await actor(request, peer), 10);
  }
  const judge = path.match(/^\/api\/(?:problems|practice-question-data|assessments)\/[^/]+\/(verify-solution|submit-solution)$/);
  if (path === "/api/compile" || judge) {
    const action = judge?.[1] || "compile";
    await reserve("compiler-ip", peer, 40);
    return reserve(action, await actor(request, peer), action === "submit-solution" ? 5 : 10);
  }
  if (path === "/api/ai/problem-help") {
    await reserve("ai-ip", peer, 20);
    const { subject, premium, limit } = await mentorPolicy(request);
    await reserve("ai-minute", subject, 5);
    return { premium, releaseDaily: await reserve("ai-day", subject, limit, day, true) };
  }
  if (path === "/api/learning/attempts") {
    return reserve("learning-start", await actor(request, peer), 10);
  }
  if (["/api/premium/quote-coupon", "/api/premium/create-order", "/api/premium/verify-payment", "/api/premium/cancel-order", "/api/premium/check-order"].includes(path)) {
    await reserve(path + "-ip", peer, 20, 10 * minute);
    return reserve(path, await actor(request, peer), 20, 10 * minute);
  }
  if (path === "/api/premium/trial") {
    return reserve("premium-trial", await actor(request, peer), 5, 10 * minute);
  }
  if (/^\/api\/premium\/refund-requests\/[^/]+$/.test(path)) {
    return reserve("student-refund-request", await actor(request, peer), 10, 10 * minute);
  }
  if (/^\/api\/premium\/admin\/(payments\/[^/]+\/refund|refund-requests\/[^/]+\/approve)$/.test(path)) {
    return reserve("refund", peer, 10, 10 * minute);
  }
}
