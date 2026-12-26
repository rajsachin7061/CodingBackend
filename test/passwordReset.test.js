import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { ResetState, User, AuthSession } from "../server/db.js";
import { handlePasswordReset, resetPeer } from "../server/passwordReset.js";
import { verifyUserPassword } from "../server/passwords.js";

const email = "student@example.org";
const request = { socket: { remoteAddress: "192.0.2.1" }, headers: {} };
const sendPath = "/api/auth/request-password-reset";
const verifyPath = "/api/auth/reset-password";
const wrong = otp => otp === "111111" ? "222222" : "111111";

function setup(t) {
  process.env.RESET_OTP_SECRET = "test".repeat(12);
  process.env.RESET_TRUSTED_PROXY_HOPS = "0";
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 23) });
  const codes = [];
  const state = new Map();
  const user = { _id: "student", passwordHash: "old-hash" };
  const mail = async (_, otp) => { codes.push(otp); };
  const session = { withTransaction: async run => run(), endSession: async () => {} };
  t.mock.method(User, "startSession", async () => session);
  t.mock.method(User, "findOne", filter => ({
    select() { return this; },
    lean: async () => filter.email === email ? { ...user } : null,
  }));
  const save = t.mock.method(User, "updateOne", async (filter, update, opts) => {
    assert.equal(opts.session, session);
    assert.equal(filter.email, email);
    assert.equal(filter._id, user._id);
    if (filter.passwordHash !== user.passwordHash) return { modifiedCount: 0 };
    assert.deepEqual(update.$unset, { password: 1 });
    user.passwordHash = update.$set.passwordHash;
    return { modifiedCount: 1 };
  });
  const revoke = t.mock.method(AuthSession, "deleteMany", async (filter, opts) => {
    assert.equal(opts.session, session);
    assert.deepEqual(filter, { userId: user._id, role: "user" });
  });
  const collection = ResetState.collection;
  t.mock.method(collection, "findOne", async ({ _id }) => state.get(_id));
  t.mock.method(collection, "updateOne", async (filter, update, opts) => {
    const row = state.get(filter._id) || { requests: [] };
    if (opts?.upsert) {
      const push = update.$push.requests;
      const key = "requests." + (push.$slice - 1);
      if (row.requests[push.$slice - 1] > filter.$or[1][key].$lte ||
          row.requests[0] > filter["requests.0"]?.$not.$gt) {
        throw Object.assign(new Error("Duplicate key"), { code: 11000 });
      }
      Object.assign(row, update.$set);
      row.requests = [...push.$each, ...row.requests].slice(0, push.$slice);
      state.set(filter._id, row);
    } else {
      if (filter.nonce !== row.nonce || row.validUntil <= filter.validUntil?.$gt) return { modifiedCount: 0 };
      for (const key of Object.keys(update.$unset)) delete row[key];
    }
    return { modifiedCount: 1 };
  });
  t.mock.method(collection, "findOneAndUpdate", async (filter, update) => {
    const row = state.get(filter._id);
    if (!row || !(row.validUntil > filter.validUntil.$gt && row.remaining > filter.remaining.$gt)) return null;
    row.remaining += update.$inc.remaining;
    return { ...row };
  });
  const send = (address = email, path = sendPath, deliver = mail) =>
    handlePasswordReset(request, path, { email: address }, deliver);
  const verify = (otp, path = verifyPath) =>
    handlePasswordReset(request, path, { email, otp, password: "replacement" }, mail);
  return { send, verify, save, revoke, user, state, codes };
}

test("reset responses and limits match for known and unknown email addresses", async t => {
  const { send, codes, state } = setup(t);
  const known = await send(" STUDENT@example.org ");
  const unknown = await send("missing@example.org");
  assert.equal(known.status, 200);
  assert.deepEqual(known, unknown);
  await flush();
  assert.equal(codes.length, 1);
  assert.match(codes[0], /^[1-9][0-9]{5}$/);
  assert.equal(JSON.stringify([...state]).includes(email), false);
  assert.equal([...state.values()].some(row => Object.values(row).includes(codes[0])), false);
  assert.deepEqual(await send(), await send("missing@example.org"));
});

test("both sending routes share the cooldown and rolling 15-minute window", async t => {
  const { send } = setup(t);
  const responses = await Promise.all([send(), send(email, "/api/auth/send-otp")]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 429]);
  assert.equal(responses.find(r => r.status === 429).body.retryAfterSeconds, 60);
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(60000);
    assert.equal((await send()).status, 200);
  }
  assert.equal((await send()).body.retryAfterSeconds, 780);
  t.mock.timers.tick(780000);
  assert.equal((await send()).status, 200);
  await flush();
});

test("five wrong guesses exhaust the code across both verification routes", async t => {
  const { send, verify, codes, save } = setup(t);
  await send();
  await flush();
  const attempts = await Promise.all(Array.from({ length: 5 }, () =>
    verify(wrong(codes[0]), "/api/auth/verify-otp-reset")));
  assert.ok(attempts.every(result => result.status === 400));
  assert.equal((await verify(codes[0])).status, 400);
  assert.equal(save.mock.callCount(), 0);
});

test("a valid fifth guess hashes the password, revokes sessions and cannot replay", async t => {
  const { send, verify, codes, save, revoke, user } = setup(t);
  await send();
  await flush();
  for (let i = 0; i < 4; i++) await verify(wrong(codes[0]));
  assert.equal((await verify(codes[0])).status, 200);
  assert.equal((await verify(codes[0])).status, 400);
  assert.equal(save.mock.callCount(), 1);
  assert.equal(revoke.mock.callCount(), 1);
  assert.equal(await verifyUserPassword(null, user, "replacement"), true);
});

test("simultaneous submissions of one code can commit only once", async t => {
  const { send, verify, codes, revoke } = setup(t);
  await send();
  await flush();
  const results = await Promise.all([verify(codes[0]), verify(codes[0])]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 400]);
  assert.equal(revoke.mock.callCount(), 1);
});

test("expiry is enforced before MongoDB TTL cleanup", async t => {
  const { send, verify, codes } = setup(t);
  await send();
  await flush();
  t.mock.timers.tick(600000);
  assert.equal((await verify(codes[0])).status, 400);
  assert.ok(ResetState.schema.indexes().some(([key, opts]) => key.purgeAt && opts.expireAfterSeconds === 0));
});

test("an intervening password change invalidates the previous code", async t => {
  const { send, verify, codes, user } = setup(t);
  await send();
  await flush();
  user.passwordHash = "changed-by-admin";
  assert.equal((await verify(codes[0])).status, 400);
});

test("a delayed failure from the first send cannot invalidate its replacement", async t => {
  const { send, verify, codes } = setup(t);
  t.mock.method(console, "error", () => {});
  let fail;
  await send(email, sendPath, () => new Promise((_, reject) => { fail = reject; }));
  await flush();
  t.mock.timers.tick(60000);
  assert.equal((await send()).status, 200);
  await flush();
  fail(new Error("delayed failure"));
  await flush();
  assert.equal((await verify(codes[0])).status, 200);
});

test("verification traffic is bounded even without an active code", async t => {
  const { verify } = setup(t);
  for (let i = 0; i < 60; i++) assert.equal((await verify("123456")).status, 400);
  const blocked = await verify("123456");
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.retryAfterSeconds, 900);
  t.mock.timers.tick(900000);
  assert.equal((await verify("123456")).status, 400);
});

test("failed delivery discards the code without exposing the provider error", async t => {
  const { send, verify } = setup(t);
  const log = t.mock.method(console, "error", () => {});
  let code;
  const response = await send(email, sendPath, async (_, otp) => {
    code = otp;
    throw new Error("private provider response");
  });
  await flush();
  assert.equal(response.status, 200);
  assert.equal((await verify(code)).status, 400);
  assert.equal(log.mock.calls[0].arguments[0], "Password reset email delivery failed.");
});

test("peer limit applies across email addresses and ignores untrusted forwarding headers", async t => {
  const { send } = setup(t);
  const forwarded = { ...request, headers: { "x-forwarded-for": "192.0.2.8, 192.0.2.9" } };
  assert.equal(resetPeer(forwarded), "192.0.2.1");
  process.env.RESET_TRUSTED_PROXY_HOPS = "1";
  assert.equal(resetPeer(forwarded), "192.0.2.9");
  for (let i = 0; i < 20; i++) assert.equal((await send(i + "@example.org")).status, 200);
  assert.equal((await send()).status, 429);
});

test("invalid input and missing secret cannot issue codes", async t => {
  const { send, verify, state } = setup(t);
  assert.equal((await send("invalid")).status, 400);
  assert.equal((await verify("abcdef")).status, 400);
  delete process.env.RESET_OTP_SECRET;
  assert.equal((await send()).status, 503);
  assert.equal(state.size, 0);
});
