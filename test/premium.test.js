import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { PDFDocument } from "pdf-lib";
import { browserHeaders } from "./mockDatabase.js";
import { handlePremiumRequest } from "../server/premiumHandler.js";
import { hasPremiumAccess } from "../server/premiumAccess.js";
import { couponDefinition, quoteCoupon, saveDiscountedOrder } from "../server/premiumCoupons.js";
import { InterviewProgress, PremiumCoupon, PremiumTrial, RoadmapProgress, TrialSettings } from "../server/db.js";
import { roadmapExercise, roadmapLessons } from "../server/premiumRoadmaps.js";
import { startAttempt } from "../server/learning.js";
import { AuthSession, Entitlement, Payment, PremiumPlan, Problem, User, WebhookEvent } from "../server/db.js";

const sign = (text, key) => crypto.createHmac("sha256", key).update(text).digest("hex");
const query = value => ({
  select() { return this; }, sort() { return this; },
  session() { return this; }, lean: async () => value,
  then(resolve) { resolve(value); },
});
const checkout = {
  razorpay_order_id: "order_1", razorpay_payment_id: "pay_1",
  razorpay_signature: sign("order_1|pay_1", "checkout"),
};
const charge = {
  id: "pay_1", order_id: "order_1", amount: 5000, currency: "INR",
  status: "captured", captured: true, amount_refunded: 0,
};

async function post(route, body, headers = {}, method = "POST") {
  const request = Readable.from([Buffer.from(JSON.stringify(body))]);
  request.method = method;
  request.headers = { ...browserHeaders("user", "t".repeat(43)), ...headers };
  const response = {
    writeHead(status, headers) { Object.assign(this, { status, headers }); },
    end(data) { this.data = data; },
  };
  await handlePremiumRequest(request, response, "/api/premium/" + route, null,
    (res, status, data) => Object.assign(res, { status, data }));
  return response;
}
function webhook(event, id, signatureSuffix = "") {
  const body = { event, payload: { payment: { entity: charge },
    refund: { entity: { payment_id: charge.id } } } };
  return post("webhook", body, { "x-razorpay-event-id": id,
    "x-razorpay-signature": sign(JSON.stringify(body), "webhook") + signatureSuffix });
}

function setup(t) {
  Object.assign(process.env, { NODE_ENV: "test", RAZORPAY_KEY_ID: "rzp_test_mock",
    RAZORPAY_KEY_SECRET: "checkout", RAZORPAY_WEBHOOK_SECRET: "webhook" });
  const payment = { _id: "p", userId: "student", amount: 5000, currency: "INR",
    orderId: "order_1", status: "created", modulesToGrant: ["DSA"], save: async () => {} };
  const grants = [];
  const events = new Map();
  const details = { ...charge };
  const fetch = t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => details }));
  t.mock.method(AuthSession, "findOne", filter => query({ role: filter.role, userId: "student" }));
  t.mock.method(User, "findById", async () => ({ _id: "student" }));
  t.mock.method(PremiumTrial, "findById", () => query(null));
  t.mock.method(Payment, "startSession", async () => ({
    withTransaction: fn => fn(), endSession: async () => {},
  }));
  t.mock.method(Payment, "findById", () => query(payment));
  t.mock.method(Payment, "findOne", filter => query(filter.orderId === payment.orderId &&
    (!filter.userId || filter.userId === payment.userId) ? payment : null));
  t.mock.method(Payment, "find", filter => query(filter.userId === payment.userId &&
    filter.status.$in.includes(payment.status) ? [payment] : []));
  t.mock.method(PremiumPlan, "find", () => query([{ code: "DSA", amount: 5000 }]));
  t.mock.method(Entitlement, "find", filter => query(grants.filter(g => g.userId === filter.userId)));
  t.mock.method(Entitlement, "findOne", filter => query(grants.find(g =>
    Object.entries(filter).every(([k, v]) => g[k] === v))));
  t.mock.method(Entitlement, "create", async ([row]) => grants.push({ ...row, save: async () => {} }));
  t.mock.method(WebhookEvent, "findOneAndUpdate", async ({ eventId }) => {
    if (!events.has(eventId)) events.set(eventId, { save: async () => {} });
    return events.get(eventId);
  });
  return { payment, grants, details, fetch };
}

test("trial settings and eligibility are enforced before claiming access", async t => {
  const { fetch } = setup(t);
  const settings = { enabled: false, days: 3 };
  const admin = browserHeaders("admin", "t".repeat(43));
  t.mock.method(TrialSettings, "findById", () => query(settings));
  const exists = t.mock.method(Payment, "exists", async () => true);
  const create = t.mock.method(PremiumTrial, "create", async () => {});
  assert.equal((await post("admin/trial", settings, {}, "PATCH")).status, 403);
  for (const days of [0, 1.2, 31, "7"]) {
    assert.equal((await post("admin/trial", { days, enabled: true }, admin, "PATCH")).status, 400);
  }
  const start = days => post("trial", { days, userId: "someone-else", expiresAt: "2099" });
  assert.equal((await start(3)).status, 409);
  settings.enabled = true;
  assert.equal((await start(30)).status, 409);
  assert.equal((await start(3)).status, 409);
  assert.equal(create.mock.callCount(), 0);
  exists.mock.mockImplementation(async () => false);
  assert.equal((await start(3)).status, 201);
  const [trial] = create.mock.calls[0].arguments;
  assert.equal(trial._id, "student");
  assert.equal(trial.expiresAt - trial.startedAt, 3 * 86400000);
  assert.equal(fetch.mock.callCount(), 0);
});

test("trial content access expires independently of paid modules, badges and pricing", async t => {
  const { grants } = setup(t);
  const trial = { startedAt: new Date(0), expiresAt: new Date(Date.now() + 60000) };
  PremiumTrial.findById.mock.mockImplementation(id => query(id === "student" ? trial : null));
  assert.equal(await hasPremiumAccess("student", "PRACTICE"), true);
  assert.equal(await hasPremiumAccess("other", "DSA"), false);
  assert.deepEqual((await post("profile-badge", {}, {}, "GET")).data.modules, []);
  t.mock.method(PremiumPlan, "findOneAndUpdate", (_, update) => query({ ...update.$setOnInsert, active: true }));
  const quote = await post("create-order", { planCode: "COMPLETE", amount: 40000, modules: ["PRACTICE"], validityDays: null });
  assert.equal(quote.data.code, "QUOTE_CHANGED");
  assert.deepEqual((await post("verify-payment", checkout)).data.access, ["DSA"]);
  assert.equal(grants.length, 1);
  trial.expiresAt = new Date(1);
  assert.equal(await hasPremiumAccess("student", "PRACTICE"), false);
  assert.equal(await hasPremiumAccess("student", "DSA"), true);
});

test("coupons validate dates, plan scope, amounts, paise rounding and available slots", () => {
  const input = { code: " learn-25 ", kind: "percent", value: 25, plan: "COMPLETE",
    expiresAt: "2030-01-01T00:00:00Z", maxOrders: 2 };
  const now = Date.parse("2029-01-01T00:00:00Z");
  const coupon = { ...couponDefinition(input, now), active: true, orders: 1 };
  assert.deepEqual(quoteCoupon(coupon, "COMPLETE", 40002, now),
    { code: "LEARN-25", originalAmount: 40002, discount: 10001 });
  for (const change of [{ code: "?" }, { kind: "other" }, { value: 0 }, { value: 100 },
    { value: 1.2 }, { plan: "OTHER" }, { maxOrders: -1 }, { expiresAt: "invalid" }, { expiresAt: "2020-01-01" }]) {
    assert.equal(couponDefinition({ ...input, ...change }, now), null);
  }
  assert.equal(quoteCoupon(coupon, "DSA", 5000, now), null);
  assert.equal(quoteCoupon(coupon, "COMPLETE", 5000, +coupon.expiresAt), null);
  for (const change of [{ orders: 2 }, { active: false }, { kind: "fixed", value: 4901 }]) {
    assert.equal(quoteCoupon({ ...coupon, ...change }, "COMPLETE", 5000, now), null);
  }
  assert.equal(quoteCoupon({ ...coupon, plan: "ALL", kind: "fixed", value: 4900 }, "DSA", 5000, now).discount, 4900);
});

test("only admins can manage codes and a preview cannot authorize a stale or forged price", async t => {
  const { fetch } = setup(t);
  const coupon = { code: "SAVE", kind: "fixed", value: 5000, plan: "DSA", active: true,
    expiresAt: new Date(Date.now() + 60000) };
  t.mock.method(PremiumPlan, "findOneAndUpdate", (_, update) => query({ ...update.$setOnInsert, active: true }));
  t.mock.method(PremiumCoupon, "findOne", () => query(coupon));
  assert.equal((await post("admin/coupons", coupon)).status, 403);
  assert.equal((await post("admin/coupons", coupon, {}, "PATCH")).status, 403);
  const body = { planCode: "DSA", couponCode: "save", amount: 59900, modules: ["DSA"], validityDays: null };
  assert.equal((await post("quote-coupon", body)).data.amount, 54900);
  const forged = await post("create-order", { ...body, amount: 100, discount: 59800 });
  assert.equal(forged.data.code, "QUOTE_CHANGED");
  coupon.active = false;
  assert.equal((await post("create-order", { ...body, amount: 54900 })).data.code, "COUPON_UNAVAILABLE");
  assert.equal(fetch.mock.callCount(), 0);
});

test("a lost coupon slot prevents checkout from being issued", async t => {
  setup(t);
  t.mock.method(PremiumCoupon, "findOneAndUpdate", async () => null);
  const create = t.mock.method(Payment, "create", async () => {});
  assert.equal(await saveDiscountedOrder({ coupon: { code: "LAST" } }), false);
  assert.equal(create.mock.callCount(), 0);
});

test("invalid signatures and mismatched provider details cannot activate orders", async t => {
  const { details, grants, fetch } = setup(t);
  assert.equal((await post("verify-payment", { ...checkout,
    razorpay_signature: checkout.razorpay_signature + "z" })).status, 400);
  assert.equal((await webhook("payment.captured", "bad", "z")).status, 400);
  assert.equal(fetch.mock.callCount(), 0);
  for (const change of [{ id: "other" }, { order_id: "other" }, { amount: 1 },
    { currency: "USD" }, { captured: false }, { amount_refunded: 5000 }]) {
    Object.assign(details, charge, change);
    assert.ok((await post("verify-payment", checkout)).status >= 400);
  }
  assert.equal(grants.length, 0);
});

test("access requires an unexpired grant backed by this student's module and payment", async t => {
  const { payment, grants } = setup(t);
  const result = await post("verify-payment", checkout);
  assert.deepEqual(result.data.access, ["DSA"]);
  const allowed = () => hasPremiumAccess("student", "DSA");
  assert.equal(await hasPremiumAccess("other", "DSA"), false);
  assert.equal(await hasPremiumAccess("student", "PRACTICE"), false);
  for (const change of [{ paymentId: "other" }, { purchaseId: "other" }, { expiresAt: new Date(1) }]) {
    const original = { ...grants[0] };
    Object.assign(grants[0], change);
    assert.equal(await allowed(), false);
    Object.assign(grants[0], original);
  }
  payment.status = "refund_pending";
  assert.equal(await allowed(), true);
  payment.status = "refunded";
  assert.equal(await allowed(), false);
});

test("duplicate capture never restores revoked or expired access", async t => {
  const { grants, fetch } = setup(t);
  await webhook("payment.captured", "first");
  grants[0].status = "inactive";
  await webhook("payment.captured", "first");
  await webhook("order.paid", "second");
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual((await post("verify-payment", checkout)).data.access, []);
  assert.equal(grants[0].status, "inactive");
  assert.equal(grants.length, 1);
});

test("a live webhook queues one confirmation and repeated verification leaves it alone", async t => {
  const { payment } = setup(t);
  process.env.RAZORPAY_KEY_ID = "rzp_live_mock";
  await webhook("payment.captured", "first");
  assert.equal(payment.confirmation.mode, "live");
  assert.equal(payment.confirmation.attempts, 0);
  const confirmation = payment.confirmation;
  confirmation.acceptedAt = new Date();
  delete confirmation.nextAttemptAt;
  await webhook("order.paid", "second");
  await post("verify-payment", checkout);
  assert.equal(payment.confirmation, confirmation);
  assert.equal(payment.confirmation.nextAttemptAt, undefined);
});

test("test checkout does not queue real email by default", async t => {
  const { payment } = setup(t);
  const previous = process.env.PAYMENT_EMAIL_TEST_MODE;
  t.after(() => {
    if (previous === undefined) delete process.env.PAYMENT_EMAIL_TEST_MODE;
    else process.env.PAYMENT_EMAIL_TEST_MODE = previous;
  });
  delete process.env.PAYMENT_EMAIL_TEST_MODE;
  await post("verify-payment", checkout);
  assert.equal(payment.status, "captured");
  assert.equal(payment.confirmation, undefined);
});

test("cumulative full refund revokes access and wins over late capture", async t => {
  const { details, grants, payment } = setup(t);
  await post("verify-payment", checkout);
  details.amount_refunded = 1000;
  await webhook("refund.processed", "partial");
  assert.equal(payment.amountRefunded, 1000);
  assert.equal(await hasPremiumAccess("student", "DSA"), true);
  Object.assign(details, { status: "refunded", amount_refunded: 5000 });
  await webhook("refund.processed", "full");
  assert.equal(grants[0].status, "refunded");
  Object.assign(details, charge);
  await webhook("payment.captured", "late");
  assert.equal(payment.status, "refunded");
  assert.equal((await post("verify-payment", checkout)).status, 409);
});

test("refund arriving before capture prevents activation", async t => {
  const { details, payment, grants } = setup(t);
  Object.assign(details, { status: "refunded", amount_refunded: 5000 });
  await webhook("refund.processed", "early");
  await webhook("order.paid", "late");
  assert.equal(payment.status, "refunded");
  assert.equal(grants.length, 0);
});

test("contest with a locked problem cannot be started", async t => {
  setup(t);
  const id = "c".repeat(24);
  t.mock.method(Problem, "find", () => query([{ _id: id, premiumModule: "DSA" }]));
  await assert.rejects(startAttempt("student", { category: "__contest__" },
    { selectedQuestionIds: [id], contestQuestionCount: 1, contestDurationSeconds: 300 }),
  { statusCode: 403 });
});

test("student requests are owner-scoped, atomic and never call Razorpay", async t => {
  const { payment, fetch } = setup(t);
  const route = "refund-requests/order_1";
  const body = { reason: "  Duplicate purchase  ", userId: "other", status: "refunded", amount: 1 };
  Object.assign(payment, { userId: "other", status: "captured", paymentId: "pay_1" });
  const claim = t.mock.method(Payment, "findOneAndUpdate", async (filter, update) => {
    assert.deepEqual(filter, {
      orderId: "order_1", userId: "student", status: "captured",
      paymentId: { $type: "string", $ne: "" }, refundRequest: { $exists: false },
    });
    if (payment.userId !== filter.userId || payment.refundRequest) return null;
    return Object.assign(payment, update.$set);
  });
  for (const reason of [" ", "a".repeat(501), { text: "invalid" }]) {
    assert.equal((await post(route, { reason })).status, 400);
  }
  assert.equal(claim.mock.callCount(), 0);
  assert.equal((await post(route, body)).status, 409);
  payment.userId = "student";
  const results = await Promise.all([post(route, body), post(route, body)]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  assert.equal(payment.refundRequest.reason, "Duplicate purchase");
  assert.equal(payment.amount, 5000);
  assert.equal(payment.status, "captured");
  assert.equal(fetch.mock.callCount(), 0);
});

test("declining requires an admin reply and prevents a stale approval", async t => {
  const { payment, fetch } = setup(t);
  const admin = browserHeaders("admin", "t".repeat(43));
  const path = "admin/refund-requests/pay_1/";
  Object.assign(payment, { status: "captured", paymentId: "pay_1",
    refundRequest: { reason: "Wrong plan", requestedAt: new Date() } });
  t.mock.method(Payment, "findOneAndUpdate", async (filter, update) => {
    assert.equal(filter.paymentId, "pay_1");
    assert.equal(filter.status, "captured");
    assert.deepEqual(filter["refundRequest.declinedAt"], { $exists: false });
    assert.deepEqual(filter["refundRequest.requestedAt"], { $exists: true });
    if (payment.refundRequest.declinedAt) return null;
    payment.refundRequest.declinedAt = update.$set["refundRequest.declinedAt"];
    payment.refundRequest.reply = update.$set["refundRequest.reply"];
    return payment;
  });
  const body = { reply: "Please provide more details." };
  assert.equal((await post(path + "decline", body)).status, 403);
  assert.equal((await post(path + "decline", { reply: "" }, admin)).status, 400);
  assert.equal((await post(path + "decline", body, admin)).status, 200);
  assert.equal(payment.refundRequest.reply, body.reply);
  assert.equal((await post(path + "approve", {}, admin)).status, 409);
  assert.equal(payment.status, "captured");
  assert.equal(fetch.mock.callCount(), 0);
});

test("admin refund claims prevent concurrent provider requests", async t => {
  const { payment, fetch } = setup(t);
  Object.assign(payment, { paymentId: "pay_1", status: "captured" });
  const path = "admin/payments/pay_1/refund";
  const admin = browserHeaders("admin", "t".repeat(43));
  t.mock.method(Payment, "findOneAndUpdate", async (filter, update) => {
    assert.equal(filter.status, "captured");
    if (payment.status !== filter.status) return null;
    return Object.assign(payment, update.$set);
  });
  t.mock.method(Payment, "updateOne", async (filter, update) => {
    assert.equal(filter.refundId, payment.refundId);
    Object.assign(payment, update.$set);
  });
  fetch.mock.mockImplementation(async () => ({ ok: true, json: async () => ({
    id: "rfnd_1", payment_id: "pay_1", status: "pending",
  }) }));
  assert.equal((await post(path, {})).status, 403);
  const results = await Promise.all([post(path, {}, admin), post(path, {}, admin)]);
  assert.deepEqual(results.map(r => r.status).sort(), [202, 409]);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(payment.status, "refund_pending");
  assert.equal(payment.refundId, "rfnd_1");
});

test("production refuses test keys before contacting the provider", async t => {
  const { fetch } = setup(t);
  process.env.NODE_ENV = "production";
  await assert.rejects(post("verify-payment", checkout), { statusCode: 503 });
  assert.equal(fetch.mock.callCount(), 0);
});

test("full refunds preserve a separate paid purchase of the same module", async t => {
  const { details, payment, grants } = setup(t);
  await post("verify-payment", checkout);
  const other = { ...payment, orderId: "order_other", paymentId: "pay_other", paidAt: new Date() };
  Payment.findOne.mock.mockImplementation(filter => query(filter.orderId ? payment : other));
  Object.assign(details, { status: "refunded", amount_refunded: 5000 });
  await webhook("refund.processed", "refund");
  assert.equal(grants[0].status, "active");
  assert.equal(grants[0].purchaseId, other.orderId);
  assert.equal(grants[0].paymentId, other.paymentId);
});

test("provider timeouts leave refund pending for reconciliation", async t => {
  const { payment, fetch } = setup(t);
  Object.assign(payment, { paymentId: "pay_1", status: "captured" });
  t.mock.method(Payment, "findOneAndUpdate", async (_, update) => Object.assign(payment, update.$set));
  fetch.mock.mockImplementation(async () => { throw new Error("timeout"); });
  await assert.rejects(post("admin/payments/pay_1/refund", {}, browserHeaders("admin", "t".repeat(43))),
    { code: "RAZORPAY_CONNECTION_FAILED" });
  assert.equal(payment.status, "refund_pending");
});

test("profile badge follows verified access without exposing payment details", async t => {
  const { payment, grants } = setup(t);
  const badge = async () => (await post("profile-badge", {}, {}, "GET")).data;
  const free = { account: "student", modules: [], recheckAfterMs: null };
  assert.deepEqual(await badge(), free);
  assert.equal((await post("profile-badge", {}, browserHeaders("admin", "t".repeat(43)), "GET")).status, 401);
  await post("verify-payment", checkout);
  assert.deepEqual(await badge(), { ...free, modules: ["DSA"] });
  grants[0].expiresAt = new Date(Date.now() + 60000);
  const timed = await badge();
  assert.ok(timed.recheckAfterMs > 0 && timed.recheckAfterMs <= 60000);
  grants[0].expiresAt = new Date(0);
  assert.deepEqual(await badge(), free);
  grants[0].expiresAt = null;
  payment.status = "refunded";
  assert.deepEqual(await badge(), free);
});

test("only the buyer can download a verified receipt, including after expiry and refunds", async t => {
  const { payment, grants } = setup(t);
  payment.receipt = "cs_test";
  const read = (headers = {}) => post("receipts/order_1", {}, headers, "GET");
  assert.equal((await read()).status, 404);
  await post("verify-payment", checkout);
  grants[0].expiresAt = new Date(0);
  assert.equal((await read(browserHeaders("admin", "t".repeat(43)))).status, 401);
  payment.userId = "another-student";
  assert.equal((await read()).status, 404);
  payment.userId = "student";
  for (const status of ["captured", "refund_pending", "refunded"]) {
    payment.status = status;
    const response = await read();
    assert.equal(response.status, 200);
    assert.equal(response.headers["Content-Type"], "application/pdf");
    assert.match(response.headers["Cache-Control"], /no-store/);
    assert.equal(response.headers["Content-Disposition"], 'attachment; filename="CodeSnipers-order_1.pdf"');
    const pdf = await PDFDocument.load(response.data);
    assert.equal(pdf.getTitle(), "CodeSnipers payment receipt cs_test");
    assert.equal(pdf.getPageCount(), 1);
  }
  for (const status of ["failed", "authorized", "cancelled"]) {
    payment.status = status;
    assert.equal((await read()).status, 404);
  }
});

test("roadmap checks enforce module membership and only persist correct answers for the signed-in user", async t => {
  const { grants } = setup(t);
  const save = t.mock.method(RoadmapProgress, "updateOne", async () => ({}));
  const answer = (id, choice) => post("roadmaps", { id, choice, passed: true, userId: "other" });
  assert.equal((await answer("scan", 1)).status, 403);
  await post("verify-payment", checkout);
  assert.equal((await answer("control", 0)).status, 400);
  assert.equal((await answer("scan", "1")).status, 400);
  assert.equal((await answer("scan", 99)).status, 400);
  const wrong = await answer("scan", 2);
  assert.equal(wrong.data.passed, false);
  assert.ok(wrong.data.hint);
  assert.equal(save.mock.callCount(), 0);
  assert.equal((await answer("scan", 1)).data.passed, true);
  assert.deepEqual(save.mock.calls[0].arguments, [
    { _id: "student" }, { $addToSet: { passed: "scan" } }, { upsert: true },
  ]);
  grants[0].expiresAt = new Date(0);
  assert.equal((await answer("scan", 1)).status, 403);
});

test("roadmap lessons separate accounts and do not expose answer keys or hints", async t => {
  t.mock.method(RoadmapProgress, "findById", id => query(id === "alice" ? { passed: ["scan"] } : null));
  const lessons = await roadmapLessons("alice", ["DSA", "PRACTICE"]);
  assert.equal(new Set(lessons.map(row => row.id)).size, 10);
  assert.equal(lessons[0].passed, true);
  assert.ok(lessons.every(row => !("answer" in row) && !("hint" in row) && !("match" in row)));
  assert.equal((await roadmapLessons("bob", ["DSA"]))[0].passed, false);
  assert.equal(roadmapExercise({ module: "DSA", tags: ["Graphs","Trees"], title: "Exercise" }).lessonId, "traverse");
  assert.equal(roadmapExercise({ module: "PRACTICE", tags: [], title: "Nested loops" }).lessonId, "control");
  assert.equal(roadmapExercise({ module: "PRACTICE", tags: [], title: "Challenge" }).lessonId, null);
});

test("interview review marks use the authenticated account and only known questions", async t => {
  const { grants, payment } = setup(t);
  const save = t.mock.method(InterviewProgress, "updateOne", async () => ({}));
  const mark = body => post("interview", body, {}, "PUT");
  const body = { id: "lookup", reviewed: true, userId: "someone-else" };
  assert.equal((await mark(body)).status, 403);
  await post("verify-payment", checkout);
  assert.equal((await mark({ ...body, id: "other" })).status, 400);
  assert.equal((await mark({ ...body, reviewed: "yes" })).status, 400);
  assert.equal(save.mock.callCount(), 0);
  assert.equal((await mark(body)).status, 200);
  assert.deepEqual(save.mock.calls[0].arguments.slice(0, 2), [
    { _id: "student" }, { $addToSet: { reviewed: "lookup" } },
  ]);
  assert.equal((await mark({ ...body, reviewed: false })).status, 200);
  assert.deepEqual(save.mock.calls[1].arguments[1], { $pull: { reviewed: "lookup" } });
  grants[0].expiresAt = new Date(0);
  assert.equal((await mark(body)).status, 403);
  grants[0].expiresAt = null;
  payment.status = "refunded";
  assert.equal((await post("interview", {}, {}, "GET")).status, 403);
  assert.equal(save.mock.callCount(), 2);
});

test("library denies free, expired and refunded accounts", async t => {
  const { payment, grants } = setup(t);
  const read = () => post("library", {}, {}, "GET");
  assert.equal((await read()).status, 403);
  await post("verify-payment", checkout);
  grants[0].expiresAt = new Date(0);
  assert.equal((await read()).status, 403);
  grants[0].expiresAt = null;
  payment.status = "refunded";
  assert.equal((await read()).status, 403);
});

test("verified capture freezes term once, expiry stops access and a fresh purchase renews", async t => {
  const { payment, grants } = setup(t);
  payment.validityDays = 30;
  const start = Date.now();
  await post("verify-payment", checkout);
  const end = grants[0].expiresAt;
  assert.ok(+end >= start + 30 * 86400000 && +end <= Date.now() + 30 * 86400000);
  await post("verify-payment", checkout);
  assert.equal(+grants[0].expiresAt, +end);
  grants[0].expiresAt = new Date(0);
  assert.equal(await hasPremiumAccess("student", "DSA"), false);
  Object.assign(payment, { status: "created", validityDays: null });
  await post("verify-payment", checkout);
  assert.equal(grants[0].expiresAt, null);
});

test("recovery finds a captured payment without a browser callback and grants once", async t => {
  const { grants, fetch, payment } = setup(t);
  payment.validityDays = 7;
  fetch.mock.mockImplementation(async () => Response.json({ count: 1, items: [charge] }));
  assert.equal((await post("check-order", { orderId: "unknown" })).status, 404);
  assert.equal(fetch.mock.callCount(), 0);
  for (const route of ["check-order", "cancel-order"]) {
    assert.equal((await post(route, { orderId: "order_1" })).data.status, "captured");
  }
  assert.equal(grants.length, 1);
  assert.ok(grants[0].expiresAt > new Date());
  assert.equal(fetch.mock.callCount(), 1);
});

test("pending, incomplete and mismatched attempts cannot resume, cancel or grant", async t => {
  const { payment, grants, fetch } = setup(t);
  for (const attempt of [{ ...charge, status: "authorized" }, { ...charge, status: "created" },
    { ...charge, order_id: "different" }, { ...charge, amount: 100 }, { ...charge, captured: false }]) {
    fetch.mock.mockImplementation(async () => Response.json({ count: 1, items: [attempt] }));
    for (const route of ["check-order", "cancel-order"]) {
      const result = await post(route, { orderId: "order_1", resume: true });
      assert.equal(result.status, 202);
      assert.equal(result.data.checkout, undefined);
    }
  }
  assert.equal(payment.status, "created");
  assert.equal(grants.length, 0);
});

test("a failed attempt cannot close an order while another attempt is pending", async t => {
  const { details, payment, fetch } = setup(t);
  Object.assign(details, { status: "failed", captured: false });
  assert.equal((await post("verify-payment", checkout)).status, 202);
  const items = [details, { ...details, id: "pay_2", status: "authorized" }];
  const order = { id: payment.orderId, amount: 5000, currency: "INR", attempts: 2, amount_paid: 0, status: "attempted" };
  fetch.mock.mockImplementation(async url => Response.json(url.endsWith("/payments") ? { count: items.length, items } : order));
  const body = { orderId: payment.orderId };
  assert.equal((await post("check-order", body)).status, 202);
  items[1].status = "failed";
  t.mock.method(Payment, "updateOne", async (_, update) => Object.assign(payment, update.$set));
  assert.equal((await post("check-order", body)).data.status, "failed");
});

test("resume uses original terms and only an unattempted order can be cancelled", async t => {
  const { payment, fetch } = setup(t);
  Object.assign(payment, { planCode: "DSA", validityDays: 14 });
  t.mock.method(Payment, "updateOne", async (filter, update) => {
    assert.equal(filter.status, "created");
    Object.assign(payment, update.$set);
  });
  fetch.mock.mockImplementation(async url => Response.json(url.endsWith("/payments") ?
    { count: 0, items: [] } : { id: payment.orderId, amount: 5000, currency: "INR", attempts: 0, amount_paid: 0, status: "created" }));
  const body = { orderId: "order_1", amount: 1, validityDays: null, resume: true };
  const { data } = await post("check-order", body);
  assert.equal(data.checkout.amount, 5000);
  assert.equal(data.checkout.plan.validityDays, 14);
  assert.equal((await post("cancel-order", body)).data.status, "cancelled");
});

test("only admins can set validity, including lifetime, and change a paid subscription expiry", async t => {
  setup(t);
  const admin = browserHeaders("admin", "t".repeat(43));
  const plan = "admin/plans/DSA";
  t.mock.method(PremiumPlan, "findOneAndUpdate", async (_, update) => update.$set);
  assert.equal((await post(plan, { validityDays: 1 }, {}, "PATCH")).status, 403);
  for (const days of [0, -5, 1.2, "10", 36501]) {
    assert.equal((await post(plan, { validityDays: days }, admin, "PATCH")).status, 400);
  }
  for (const days of [1, 365, null]) {
    assert.equal((await post(plan, { validityDays: days }, admin, "PATCH")).data.plan.validityDays, days);
  }
  const args = { module: "DSA", userId: "a".repeat(24), purchaseId: "order_1", previous: null, expiresAt: new Date().toISOString() };
  assert.equal((await post("admin/expiry", args, {}, "PATCH")).status, 403);
  t.mock.method(Payment, "exists", async filter => filter.status === "captured");
  t.mock.method(Entitlement, "findOneAndUpdate", async (filter, update) => {
    assert.equal(filter.purchaseId, args.purchaseId);
    assert.equal(filter.status, "active");
    return update.$set;
  });
  assert.equal((await post("admin/expiry", args, admin, "PATCH")).data.expiresAt, args.expiresAt);
});
