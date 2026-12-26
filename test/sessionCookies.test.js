import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { once } from "node:events";
import { handleApiRequest } from "../server/apiHandler.js";
import { User, AuthSession, LearningAttempt, Submission, Problem } from "../server/db.js";
import { mockDatabase, browserHeaders } from "./mockDatabase.js";
import { allowBrowserRequest, readSessionToken, writeSessionCookie } from "../server/sessionCookies.js";

const student = { name: "Student", email: "student@example.org", password: "test passphrase" };
const admin = { username: "teacher", password: "test administrator" };
const role = { "x-session-role": "admin" };
const cookie = res => res.headers.get("set-cookie").split(";")[0];

async function fixture(t) {
  mockDatabase(t);
  process.env.NODE_ENV = "production";
  process.env.ADMIN_USERNAME = admin.username;
  process.env.ADMIN_PASSWORD = admin.password;
  const sessions = new Map();
  let account;
  const query = value => ({ sort() { return this; }, select() { return this; }, lean: async () => value });
  t.mock.method(User, "create", async fields => {
    account = { ...fields, _id: "a".repeat(24) };
    return account;
  });
  t.mock.method(User, "findById", async id => id === account?._id ? account : null);
  t.mock.method(User, "findOne", filter => ({
    select: async () => filter.email === account?.email ? account : null,
  }));
  for (const model of [LearningAttempt, Submission, Problem]) {
    t.mock.method(model, "find", () => query([]));
  }
  t.mock.method(AuthSession, "create", async fields => {
    sessions.set(fields.tokenHash, { ...fields, _id: fields.tokenHash });
    return sessions.get(fields.tokenHash);
  });
  t.mock.method(AuthSession, "findOne", filter => {
    const row = sessions.get(filter.tokenHash);
    return query(row && row.role === filter.role && row.cookieVersion === filter.cookieVersion &&
      row.expiresAt > filter.expiresAt.$gt ? row : null);
  });
  t.mock.method(AuthSession, "deleteOne", async filter => {
    sessions.delete(filter.tokenHash || filter._id);
  });
  const server = http.createServer(handleApiRequest);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = "http://127.0.0.1:" + server.address().port;
  const call = (path, method = "GET", body, extra = {}) => {
    const headers = { ...browserHeaders(), "Content-Type": "application/json", ...extra };
    delete headers.host;
    for (const key of Object.keys(headers)) if (headers[key] == null) delete headers[key];
    return fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  };
  return { call, sessions };
}

test("a signed-out same-origin session check returns an anonymous session", async t => {
  const { call } = await fixture(t);
  const response = await call("/api/auth/session", "GET", null, {
    origin: null, "Content-Type": null,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { user: null, admin: false });
  assert.equal(response.headers.has("set-cookie"), false);
});

test("registration, sign-in, rotation and logout use only a secure server session cookie", async t => {
  const { call, sessions } = await fixture(t);
  const registration = await call("/api/users", "POST", student);
  assert.equal(registration.status, 201);
  const header = registration.headers.get("set-cookie");
  assert.match(header, /^__Host-leaders-user=[a-zA-Z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
  assert.doesNotMatch(header, /Domain=/i);
  const first = cookie(registration);
  const rawToken = first.split("=")[1];
  const response = await registration.json();
  assert.equal(response.authenticated, true);
  assert.equal("accessToken" in response, false);
  assert.equal(JSON.stringify(response).includes(rawToken), false);
  assert.equal(sessions.has(rawToken), false);
  const login = await call("/api/auth/login", "POST", student, { cookie: first });
  assert.equal(login.status, 200);
  assert.equal("accessToken" in await login.json(), false);
  const current = cookie(login);
  assert.notEqual(current, first);
  assert.equal(sessions.size, 1);
  const read = headers => call("/api/auth/session", "GET", null, headers).then(r => r.json());
  assert.equal((await read({ cookie: first })).user, null);
  assert.equal((await read({ cookie: current })).user.email, student.email);
  assert.equal((await read({ authorization: "Bearer " + current.split("=")[1] })).user, null);
  const logout = await call("/api/auth/logout", "POST", {}, { cookie: current });
  assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal(sessions.size, 0);
  assert.equal((await read({ cookie: current })).user, null);
});

test("admin and student credentials are role bound and can be signed out separately", async t => {
  const { call, sessions } = await fixture(t);
  const userCookie = cookie(await call("/api/users", "POST", student));
  const login = await call("/api/admin/login", "POST", admin, role);
  const adminCookie = cookie(login);
  assert.match(adminCookie, /^__Host-leaders-admin=/);
  assert.equal("accessToken" in await login.json(), false);
  const both = { cookie: userCookie + "; " + adminCookie };
  const state = await (await call("/api/auth/session", "GET", null, both)).json();
  assert.equal(state.user.email, student.email);
  assert.equal(state.admin, true);
  assert.equal((await call("/api/users", "GET", null, both)).status, 403);
  const swapped = { ...role, cookie: userCookie.replace("leaders-user", "leaders-admin") };
  assert.equal((await call("/api/users", "GET", null, swapped)).status, 403);
  const logout = await call("/api/premium/admin/logout", "POST", {}, { ...both, ...role });
  assert.match(logout.headers.get("set-cookie"), /^__Host-leaders-admin=;.*Max-Age=0/);
  assert.equal(sessions.size, 1);
  assert.equal((await call("/api/profile", "GET", null, both)).status, 200);
  sessions.values().next().value.cookieVersion = undefined;
  assert.equal((await call("/api/profile", "GET", null, both)).status, 401);
});

test("writes require an approved origin and a custom header including login and logout", async t => {
  const { call } = await fixture(t);
  for (const headers of [
    { origin: null }, { origin: "null" }, { origin: "https://app.example.org.other.test" },
    { "x-csrf-protection": null }, { "x-csrf-protection": "0" },
  ]) {
    const response = await call("/api/auth/login", "POST", student, headers);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, "CSRF_REJECTED");
  }
  const login = await call("/api/admin/login", "POST", admin, role);
  const session = { cookie: cookie(login), ...role };
  const logout = await call("/api/admin/logout", "POST", {}, { ...session, "x-csrf-protection": null });
  assert.equal(logout.status, 403);
  assert.equal((await (await call("/api/auth/session", "GET", null, session)).json()).admin, true);
  for (const method of ["PUT", "PATCH", "DELETE"]) {
    const denied = await call("/api/users", method, {}, { ...session, origin: "https://other.test" });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.has("access-control-allow-origin"), false);
  }
});

test("credentialed CORS allows only exact origins and never reflects wildcards", async t => {
  const { call } = await fixture(t);
  const preflight = await call("/api/auth/login", "OPTIONS");
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "https://app.example.org");
  assert.equal(preflight.headers.get("access-control-allow-credentials"), "true");
  assert.match(preflight.headers.get("access-control-allow-headers"), /X-CSRF-Protection/);
  assert.match(preflight.headers.get("vary"), /Origin/);
  process.env.CORS_ORIGIN = "*";
  assert.equal((await call("/api/auth/login", "OPTIONS")).status, 403);
});

test("only the exact signed callback POST paths bypass browser checks", () => {
  const req = { method: "POST", headers: {} };
  for (const path of ["/api/premium/webhook", "/api/email/resend-webhook", "/api/email/unsubscribe"]) {
    assert.equal(allowBrowserRequest(req, {}, path), true);
    assert.equal(allowBrowserRequest(req, {}, path + "/other"), false);
    assert.equal(allowBrowserRequest({ ...req, method: "PUT" }, {}, path), false);
  }
});

test("loopback development uses a separate HttpOnly cookie and duplicate cookies are rejected", () => {
  process.env.NODE_ENV = "development";
  delete process.env.RENDER;
  delete process.env.CORS_ORIGIN;
  const req = { method: "POST", headers: {
    host: "localhost:3002", origin: "http://localhost:5173", "x-csrf-protection": "1",
  } };
  let header;
  const res = { setHeader() {}, appendHeader(_, text) { header = text; } };
  assert.equal(allowBrowserRequest(req, res, "/api/auth/logout"), true);
  writeSessionCookie(req, res, "user", { token: "a".repeat(43), expiresAt: new Date(Date.now()+60000) });
  assert.match(header, /^dev-leaders-user=.*HttpOnly/);
  req.headers.cookie = header.split(";")[0];
  assert.equal(readSessionToken(req, "user"), "a".repeat(43));
  req.headers.cookie += "; " + req.headers.cookie;
  assert.equal(readSessionToken(req, "user"), null);
});
