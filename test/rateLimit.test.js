import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { handleApiRequest } from "../server/apiHandler.js";
import { AuthSession, Entitlement, PremiumTrial, RateWindow, User } from "../server/db.js";
import { limitApiRequest, mentorAccess, reserve, reserveLogin, RateLimitError } from "../server/rateLimit.js";
import { requestPeer } from "../server/requestPeer.js";
import { browserHeaders, mockDatabase } from "./mockDatabase.js";

const peer = (ip = "192.0.2.1") => ({ method: "POST", socket: { remoteAddress: ip }, headers: browserHeaders() });
const minute = 60000;
const tick = (t, ms) => t.mock.timers.tick(ms);

function setup(t) {
  process.env.TRUSTED_PROXY_HOPS = "0";
  process.env.AI_DAILY_REQUEST_LIMIT = "5";
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 23) });
  const rows = new Map();
  mockDatabase(t, async (filter, update, opts) => {
    const hits = rows.get(filter._id) || [];
    if (update.$pull) {
      rows.set(filter._id, hits.filter(hit => hit.id !== update.$pull.hits.id));
      return;
    }
    assert.equal(opts.upsert, true);
    const { $each, $slice } = update.$push.hits;
    const field = "hits." + ($slice - 1) + ".at";
    assert.equal(filter.$or[0][field].$exists, false);
    assert.ok(update.$max.expiresAt > new Date());
    if (hits.length >= $slice && hits[$slice - 1].at > filter.$or[1][field].$lte) {
      throw Object.assign(new Error("duplicate"), { code: 11000 });
    }
    rows.set(filter._id, [...$each, ...hits].slice(0, $slice));
  });
  t.mock.method(RateWindow.collection, "findOne", async ({ _id }, options) => {
    const hits = rows.get(_id) || [];
    const slice = options.projection.hits?.$slice;
    return { hits: slice ? hits.slice(slice[0], slice[0] + slice[1]) : hits };
  });
  return rows;
}

async function call(path, body = {}, method = "POST", ip) {
  const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),
    peer(ip), { url: path, method });
  const response = {
    headers: {},
    setHeader(key, value) { this.headers[key] = value; },
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers); },
    end(json) { if (json) this.body = JSON.parse(json); },
  };
  await handleApiRequest(request, response);
  return response;
}

test("sliding windows expire on the boundary and simultaneous requests cannot exceed capacity", async t => {
  const rows = setup(t);
  const jobs = await Promise.allSettled(Array.from({ length: 12 }, () =>
    reserve("test", "student@example.org", 5)));
  assert.equal(jobs.filter(job => job.status === "fulfilled").length, 5);
  assert.equal(jobs.filter(job => job.reason instanceof RateLimitError).length, 7);
  assert.equal(JSON.stringify([...rows]).includes("student@example.org"), false);
  tick(t, minute - 1);
  await assert.rejects(reserve("test", "student@example.org", 5), { retryAfterSeconds: 1 });
  tick(t, 1);
  await reserve("test", "student@example.org", 5);
  assert.equal(RateWindow.schema.indexes()[0][1].expireAfterSeconds, 0);
});

test("failed logins share a normalized account budget across peers and expose Retry-After", async t => {
  setup(t);
  const find = t.mock.method(User, "findOne", () => ({ select: async () => null }));
  const login = i => call("/api/auth/login", {
    email: i % 2 ? " STUDENT@example.org " : "student@example.org", password: "wrong",
  }, "POST", "192.0.2." + i);
  for (let i = 1; i <= 5; i++) assert.equal((await login(i)).status, 401);
  tick(t, 2300);
  const limited = await login(6);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers["Retry-After"], "898");
  assert.equal(limited.body.retryAfterSeconds, 898);
  assert.equal(limited.body.code, "RATE_LIMITED");
  assert.equal(find.mock.callCount(), 5);
});

test("successful reservations release only their own login slot", async t => {
  setup(t);
  const release = await reserveLogin("user@example.org");
  for (let i = 0; i < 4; i++) await reserveLogin("user@example.org");
  await release();
  await release();
  await reserveLogin("user@example.org");
  await assert.rejects(reserveLogin("user@example.org"), RateLimitError);
});

test("both admin sign-in routes share one failed login budget", async t => {
  setup(t);
  process.env.ADMIN_USERNAME = "test-admin";
  process.env.ADMIN_PASSWORD = "test-only";
  for (let i = 0; i < 5; i++) {
    assert.equal((await call("/api/admin/login", { username: "unknown", password: "wrong" })).status, 401);
  }
  assert.equal((await call("/api/premium/admin/login")).status, 429);
});

test("registration, execution, verification, submission and learning use distinct budgets", async t => {
  setup(t);
  for (const [path, limit] of [
    ["/api/users", 5], ["/api/compile", 10], ["/api/problems/a/verify-solution", 10],
    ["/api/problems/a/submit-solution", 5], ["/api/learning/attempts", 10],
  ]) {
    for (let i = 0; i < limit; i++) await limitApiRequest(peer(), path);
    await assert.rejects(limitApiRequest(peer(), path.replace("/a/", "/b/")), RateLimitError);
    await limitApiRequest(peer("192.0.2.9"), path);
  }
});

test("AI quota follows verified student across IPs and refunds a failed provider call", async t => {
  setup(t);
  t.mock.method(Entitlement, "find", () => ({ sort() { return this; }, lean: async () => [] }));
  t.mock.method(PremiumTrial, "findById", () => ({ lean: async () => null }));
  t.mock.method(AuthSession, "findOne", () => ({ lean: async () => ({ role: "user", userId: "alice" }) }));
  t.mock.method(User, "findById", async () => ({ _id: "alice" }));
  const ask = i => limitApiRequest({
    ...peer("192.0.2." + i), headers: browserHeaders("user", "a".repeat(43)),
  }, "/api/ai/problem-help");
  const { releaseDaily: refund } = await ask(1);
  for (let i = 2; i <= 5; i++) await ask(i);
  await refund();
  await assert.rejects(ask(6), { retryAfterSeconds: 60 });
  tick(t, minute);
  await ask(7);
  await assert.rejects(ask(8), { retryAfterSeconds: 86340 });
});

test("mentor quota grows during trial and reverts at expiry without resetting usage", async t => {
  setup(t);
  process.env.AI_PREMIUM_DAILY_REQUEST_LIMIT = "25";
  t.mock.method(AuthSession, "findOne", () => ({ lean: async () => ({ role: "user", userId: "student" }) }));
  t.mock.method(User, "findById", async () => ({ _id: "student" }));
  t.mock.method(Entitlement, "find", () => ({ sort() { return this; }, lean: async () => [] }));
  const trial = { startedAt: new Date(), expiresAt: new Date(Date.now() + 2 * minute) };
  t.mock.method(PremiumTrial, "findById", () => ({ lean: async () => trial }));
  const req = { ...peer(), headers: browserHeaders("user", "t".repeat(43)) };
  const ask = () => limitApiRequest(req, "/api/ai/problem-help");
  assert.equal((await mentorAccess(req)).remaining, 25);
  for (let i = 0; i < 5; i++) await ask();
  tick(t, minute);
  assert.equal((await ask()).premium, true);
  assert.equal((await mentorAccess(req)).remaining, 19);
  tick(t, minute);
  assert.equal((await mentorAccess(req)).remaining, 0);
  await assert.rejects(ask(), RateLimitError);
});

test("payment limits stay independent and apply to each operation", async t => {
  setup(t);
  for (const operation of ["create-order", "verify-payment", "cancel-order"]) {
    const path = "/api/premium/" + operation;
    for (let i = 0; i < 20; i++) await limitApiRequest(peer(), path);
    await assert.rejects(limitApiRequest(peer(), path), { retryAfterSeconds: 600 });
  }
});

test("general quota covers unknown URLs while health, preflight and provider callbacks remain independent", async t => {
  setup(t);
  for (let i = 0; i < 100; i++) await limitApiRequest(peer(), "/api/" + i);
  assert.equal((await call("/api/other", {}, "GET")).status, 429);
  const writes = RateWindow.collection.updateOne.mock.callCount();
  assert.equal((await call("/api/other", {}, "GET")).status, 429);
  assert.equal(RateWindow.collection.updateOne.mock.callCount(), writes);
  assert.equal((await call("/api/health", {}, "GET")).status, 200);
  assert.equal((await call("/api/users", {}, "OPTIONS")).status, 204);
  await limitApiRequest(peer(), "/api/premium/webhook");
  await limitApiRequest(peer(), "/api/email/resend-webhook");
  await assert.rejects(limitApiRequest(peer(), "/api/premium/webhook/other"), RateLimitError);
  tick(t, minute);
  await limitApiRequest(peer(), "/api/other");
});

test("default peer resolution ignores forged headers and normalizes mapped IPv4", () => {
  process.env.TRUSTED_PROXY_HOPS = "0";
  const req = peer("::ffff:192.0.2.5");
  req.headers["x-forwarded-for"] = "192.0.2.7, 192.0.2.8";
  assert.equal(requestPeer(req), "192.0.2.5");
  process.env.TRUSTED_PROXY_HOPS = "1";
  assert.equal(requestPeer(req), "192.0.2.8");
});

test("counter failure stops requests before contacting an external service", async t => {
  setup(t);
  RateWindow.collection.updateOne.mock.mockImplementation(async () => { throw new Error("private details"); });
  const fetch = t.mock.method(globalThis, "fetch", async () => {});
  const result = await call("/api/ai/problem-help");
  assert.equal(result.status, 503);
  assert.equal(result.body.code, "RATE_STORE_UNAVAILABLE");
  assert.equal(result.headers["Retry-After"], "5");
  assert.equal(JSON.stringify(result.body).includes("private details"), false);
  assert.equal(fetch.mock.callCount(), 0);
});
