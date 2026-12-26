import { readBytes, readRequestJson, literalPattern } from "./requestInput.js";
import { premiumLibrary } from "./premiumLibrary.js";
import { checkRoadmapAnswer, roadmapExercise, roadmapLessons } from "./premiumRoadmaps.js";
import { interviewQuestions, markInterviewQuestion } from "./interviewPrep.js";
import { normalizeCoupon, couponDefinition, quoteCoupon, saveDiscountedOrder } from "./premiumCoupons.js";
import { hasReceipt, paymentReceipt } from "./paymentReceipt.js";
import { queueConfirmation } from "./paymentConfirmation.js";
/* eslint-env node */
import { isProduction } from "./environment.js";
import crypto from "node:crypto";
import { reserveAdminLogin } from "./rateLimit.js";
import {
  Entitlement,
  Payment,
  PremiumPlan,
  PremiumCoupon,
  PremiumTrial,
  TrialSettings,
  User,
  WebhookEvent,
} from "./db.js";
import {
  startSession,
  endSession,
  getRequestIdentity,
  getActiveEntitlements,
  getPaidEntitlements,
  isEntitlementCurrent,
} from "./premiumAccess.js";

const MODULES = ["DSA", "PRACTICE"];
const orderCreationLocks = new Set();
const DEFAULT_PLANS = [
  {
    code: "DSA",
    name: "DSA Premium",
    amount: 59900,
    currency: "INR",
    modules: ["DSA"],
    features: [
      "Advanced DSA problem access",
      "Premium DSA learning content",
      "Detailed problem explanations",
      "Advanced DSA practice resources",
    ],
  },
  {
    code: "PRACTICE",
    name: "Practice Premium",
    amount: 49900,
    currency: "INR",
    modules: ["PRACTICE"],
    features: [
      "Advanced coding practice",
      "Topic-wise coding questions",
      "Advanced test cases",
      "Practice resources",
    ],
  },
  {
    code: "COMPLETE",
    name: "Complete Premium",
    amount: 99900,
    currency: "INR",
    modules: MODULES,
    features: [
      "All DSA Premium features",
      "All Practice Premium features",
      "Complete access to both premium modules",
    ],
  },
];

export const seedPremiumPlans = async () =>
  Promise.all(
    DEFAULT_PLANS.map((plan) =>
      PremiumPlan.findOneAndUpdate(
        { code: plan.code },
        { $setOnInsert: plan },
        { upsert: true, new: true, runValidators: true },
      ).lean(),
    ),
  );

export const calculatePremiumAmount = ({
  plan,
  existingModules = [],
  modulePrices = {},
}) => {
  const missingModules = plan.modules.filter(
    (moduleName) => !existingModules.includes(moduleName),
  );

  if (!missingModules.length) {
    return { amount: 0, missingModules };
  }

  if (plan.code !== "COMPLETE") {
    return { amount: plan.amount, missingModules };
  }

  const amount = Math.max(
    0,
    plan.amount -
      existingModules.reduce(
        (sum, moduleName) => sum + (modulePrices[moduleName] || 0),
        0,
      ),
  );

  return { amount, missingModules };
};

export const verifyRazorpaySignature = ({
  orderId,
  paymentId,
  signature,
  secret,
}) => {
  if (!orderId || !paymentId || typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature) || !secret) {
    return false;
  }

  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${orderId}|${paymentId}`)
    .digest();
  let actual;

  try {
    actual = Buffer.from(signature, "hex");
  } catch {
    return false;
  }

  return actual.length === expected.length &&
    crypto.timingSafeEqual(actual, expected);
};

export const verifyRazorpayWebhookSignature = ({
  payload,
  signature,
  secret,
}) => {
  if (!payload || typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature) || !secret) {
    return false;
  }
  const expected = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest();
  let supplied;
  try {
    supplied = Buffer.from(signature, "hex");
  } catch {
    return false;
  }
  return supplied.length === expected.length &&
    crypto.timingSafeEqual(supplied, expected);
};

const safeEqualText = (first, second) => {
  const firstHash = crypto.createHash("sha256").update(first).digest();
  const secondHash = crypto.createHash("sha256").update(second).digest();
  return crypto.timingSafeEqual(firstHash, secondHash) && first === second;
};

const readJson = request => readRequestJson(request, 64 * 1024);

const getUserIdentity = async (request, response, sendJson) => {
  const identity = await getRequestIdentity(request);

  if (!identity || identity.role !== "user") {
    sendJson(response, 401, {
      code: "AUTHENTICATION_REQUIRED",
      message: "Please sign in again to continue.",
    });
    return null;
  }

  return identity;
};

const getAdminIdentity = async (request, response, sendJson) => {
  const identity = await getRequestIdentity(request);

  if (!identity || identity.role !== "admin") {
    sendJson(response, 403, {
      code: "ADMIN_REQUIRED",
      message: "Administrator access is required.",
    });
    return null;
  }

  return identity;
};

const getRazorpayConfig = () => {
  const keyId = (process.env.RAZORPAY_KEY_ID || "").trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || "").trim();
  if (!keyId || !keySecret || (isProduction() && !keyId.startsWith("rzp_live_"))) {
    const error = new Error("Razorpay is not configured on this server.");
    error.statusCode = 503;
    error.code = "RAZORPAY_NOT_CONFIGURED";
    throw error;
  }
  return { keyId, keySecret };
};

const razorpayRequest = async (endpoint, { method = "GET", body } = {}) => {
  const { keyId, keySecret } = getRazorpayConfig();
  let response;
  try {
    response = await fetch(`https://api.razorpay.com/v1${endpoint}`, {
      method,
      redirect: "error",
      headers: {
        Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15000),
    });
  } catch (cause) {
    const error = new Error(
      cause?.name === "TimeoutError"
        ? "Razorpay request timed out. Please try again."
        : "Unable to connect to Razorpay. Please try again.",
    );
    error.statusCode = cause?.name === "TimeoutError" ? 504 : 502;
    error.code = "RAZORPAY_CONNECTION_FAILED";
    throw error;
  }
  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    const error = new Error(
      "Razorpay could not process the request.",
    );
    error.statusCode = 502;
    error.providerStatus = response.status;
    error.code = "RAZORPAY_REQUEST_FAILED";
    throw error;
  }

  return payload;
};

const planResponse = (plan) => ({
  validityDays: plan.validityDays ?? null,
  code: plan.code,
  name: plan.name,
  amount: plan.amount,
  currency: plan.currency,
  modules: plan.modules,
  features: plan.features,
  active: plan.active,
});

const paymentResponse = (payment) => ({
  coupon: payment.coupon || null,
  refundRequest: payment.refundRequest || null,
  amountRefunded: payment.amountRefunded || 0,
  receiptAvailable: hasReceipt(payment),
  confirmationStatus: payment.confirmation?.acceptedAt ? "sent"
    : payment.confirmation?.failedAt ? "failed"
    : payment.status === "captured" && payment.confirmation?.nextAttemptAt ? "queued" : null,
  validityDays: payment.validityDays ?? null,
  id: payment._id.toString(),
  planCode: payment.planCode,
  modules: payment.modulesToGrant,
  amount: payment.amount,
  currency: payment.currency,
  provider: payment.provider,
  orderId: payment.orderId,
  paymentId: payment.paymentId || "",
  status: payment.status,
  paidAt: payment.paidAt,
  refundedAt: payment.refundedAt,
  failureReason: payment.failureReason,
  createdAt: payment.createdAt,
});

const splitPurchaseAmount = (amount, modules, modulePrices) => {
  const totalPrice = modules.reduce(
    (sum, moduleName) => sum + (modulePrices[moduleName] || 0),
    0,
  );
  let allocated = 0;

  return modules.map((moduleName, index) => {
    const share =
      index === modules.length - 1
        ? amount - allocated
        : Math.round((amount * (modulePrices[moduleName] || 0)) / totalPrice);
    allocated += share;
    return { module: moduleName, amount: share };
  });
};

const unsettled = ["created", "authorized", "failed", "cancelled"];
const validId = id => typeof id === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(id);

const matchesOrder = (payment, details, id) =>
  validId(id) && details?.id === id && details.order_id === payment.orderId &&
  details.amount === payment.amount && details.currency === payment.currency &&
  (unsettled.includes(payment.status) || payment.paymentId === id);

const isCaptured = details =>
  details.status === "captured" && details.captured === true &&
  Number.isSafeInteger(details.amount_refunded) &&
  details.amount_refunded >= 0 && details.amount_refunded < details.amount &&
  details.refund_status !== "full";

const isFullRefund = details =>
  details.status === "refunded" && details.amount_refunded === details.amount;

const applyPayment = async (payment, details) => {
  const paymentId = details.id;
  const fullRefund = isFullRefund(details);
  if (!fullRefund && !isCaptured(details)) return false;
  const session = await Payment.startSession();
  try {
    return await session.withTransaction(async () => {
      const currentPayment = await Payment.findById(payment._id).session(session);
      if (!currentPayment || String(currentPayment.userId) !== String(payment.userId) ||
          !matchesOrder(currentPayment, details, paymentId) ||
          currentPayment.status === "refunded") return false;

      if (fullRefund) {
        currentPayment.status = "refunded";
        currentPayment.paymentId = paymentId;
        currentPayment.amountRefunded = currentPayment.amount;
        currentPayment.refundedAt = new Date();
        await currentPayment.save({ session });
        await revokePurchase(currentPayment, session);
        return false;
      }

      if (!unsettled.includes(currentPayment.status)) {
        // Duplicate captures may update totals, never recreate a revoked grant.
        if (details.amount_refunded > (currentPayment.amountRefunded || 0)) {
          currentPayment.amountRefunded = details.amount_refunded;
          await currentPayment.save({ session });
        }
        return currentPayment.status === "captured";
      }
      currentPayment.amountRefunded = details.amount_refunded;
      currentPayment.status = "captured";
      currentPayment.paymentId = paymentId;
      currentPayment.paidAt = details.created_at ? new Date(details.created_at * 1000) : new Date();
      // The purchased term starts on first verified activation, even for delayed capture.
      currentPayment.expiresAt = currentPayment.validityDays
        ? new Date(Date.now() + currentPayment.validityDays * 86400000) : null;
      currentPayment.failureReason = "";
      queueConfirmation(currentPayment);
      await currentPayment.save({ session });

      const modulePlans = await PremiumPlan.find({
        code: { $in: ["DSA", "PRACTICE"] },
      })
        .select("code amount")
        .session(session)
        .lean();
      const modulePrices = Object.fromEntries(
        modulePlans.map((plan) => [plan.code, plan.amount]),
      );
      const shares = splitPurchaseAmount(
        currentPayment.amount,
        currentPayment.modulesToGrant,
        modulePrices,
      );

      for (const { module, amount } of shares) {
        const entitlement = await Entitlement.findOne({
          userId: currentPayment.userId,
          module,
        }).session(session);
        const fields = {
          purchaseId: currentPayment.orderId,
          paymentId,
          purchaseAmount: amount,
          purchaseDate: currentPayment.paidAt,
          expiresAt: currentPayment.expiresAt,
          provider: currentPayment.provider,
          status: "active",
        };

        if (entitlement) {
          if (
            entitlement.status !== "active" ||
            (entitlement.expiresAt && entitlement.expiresAt <= new Date())
          ) {
            Object.assign(entitlement, fields);
            await entitlement.save({ session });
          }
        } else {
          await Entitlement.create(
            [
              {
                userId: currentPayment.userId,
                module,
                ...fields,
              },
            ],
            { session },
          );
        }
      }
      return true;
    });
  } finally {
    await session.endSession();
  }
};

async function revokePurchase(payment, session) {
  for (const module of payment.modulesToGrant) {
    const grant = await Entitlement.findOne({
      userId: payment.userId, module, status: "active",
      purchaseId: payment.orderId, paymentId: payment.paymentId,
    }).session(session);
    if (!grant) continue;
    // A second checkout may have paid for the same module.
    const other = await Payment.findOne({
      userId: payment.userId, modulesToGrant: module,
      status: { $in: ["captured", "refund_pending"] },
      paymentId: { $type: "string", $ne: payment.paymentId },
      paidAt: { $gte: grant.purchaseDate },
    }).sort({ paidAt: -1 }).session(session);
    if (other) {
      const plans = await PremiumPlan.find({ code: { $in: other.modulesToGrant } })
        .select("code amount").session(session).lean();
      const prices = Object.fromEntries(plans.map(plan => [plan.code, plan.amount]));
      const shares = splitPurchaseAmount(other.amount, other.modulesToGrant, prices);
      Object.assign(grant, {
        purchaseId: other.orderId, paymentId: other.paymentId, purchaseDate: other.paidAt,
        expiresAt: other.expiresAt ?? null,
        purchaseAmount: shares.find(share => share.module === module).amount,
      });
    } else {
      grant.status = "refunded";
      grant.expiresAt = new Date();
    }
    await grant.save({ session });
  }
}

const handleAdminLogin = async (request, response, sendJson) => {
  const username = (
    process.env.ADMIN_USERNAME ||
    process.env.PREMIUM_ADMIN_USERNAME ||
    ""
  ).trim();
  const password =
    process.env.ADMIN_PASSWORD || process.env.PREMIUM_ADMIN_PASSWORD || "";

  if (!username || !password) {
    sendJson(response, 503, {
      code: "ADMIN_NOT_CONFIGURED",
      message:
        "Administrator access is not configured. Set ADMIN_USERNAME and ADMIN_PASSWORD in CodingBackend/.env, then restart the backend.",
    });
    return true;
  }

  const body = await readJson(request);
  const release = await reserveAdminLogin(request);
  const providedUsername =
    typeof body.username === "string" ? body.username.trim() : "";
  const providedPassword =
    typeof body.password === "string" ? body.password : "";

  if (
    !safeEqualText(providedUsername, username) ||
    !safeEqualText(providedPassword, password)
  ) {
    sendJson(response, 401, { message: "Administrator credentials are incorrect." });
    return true;
  }

  await release();
  const session = await startSession(request, response, {
    role: "admin",
    adminUsername: username,
  });
  sendJson(response, 200, {
    authenticated: true,
    expiresAt: session.expiresAt,
  });
  return true;
};

async function manageCoupon(request, response, sendJson) {
  if (!await getAdminIdentity(request, response, sendJson)) return true;
  const body = await readJson(request);
  if (request.method === "PATCH") {
    const code = normalizeCoupon(body?.code);
    if (!code || typeof body.active !== "boolean") {
      sendJson(response, 400, { message: "Invalid coupon update." });
    } else {
      const coupon = await PremiumCoupon.findOneAndUpdate({ code }, { $set: { active: body.active } }, { new: true });
      if (!coupon) sendJson(response, 404, { message: "Coupon not found." });
      else sendJson(response, 200, { coupon });
    }
  } else {
    const fields = couponDefinition(body);
    if (!fields) {
      sendJson(response, 400, { message: "Check the coupon code, amount, plan, order limit and future expiry." });
    } else {
      try {
        const coupon = await PremiumCoupon.create(fields);
        sendJson(response, 201, { coupon });
      } catch (error) {
        if (error.code !== 11000) throw error;
        sendJson(response, 409, { message: "This coupon code already exists." });
      }
    }
  }
  return true;
}

const handleCreateOrder = async (request, response, sendJson, preview = false) => {
  const identity = await getUserIdentity(request, response, sendJson);
  if (!identity) return true;

  const userKey = identity.userId.toString();
  if (orderCreationLocks.has(userKey)) {
    sendJson(response, 409, {
      code: "PAYMENT_PENDING",
      message: "A payment order is already being created for this account.",
    });
    return true;
  }
  orderCreationLocks.add(userKey);
  try {
  const body = await readJson(request);
  const code = typeof body.planCode === "string" ? body.planCode.trim().toUpperCase() : "";
  if (!["DSA", "PRACTICE", "COMPLETE"].includes(code)) {
    sendJson(response, 400, { message: "Select a valid premium plan." });
    return true;
  }

  const plans = await seedPremiumPlans();
  const plan = plans.find((item) => item.code === code);
  if (!plan?.active) {
    sendJson(response, 404, { message: "This premium plan is unavailable." });
    return true;
  }

  const active = await getPaidEntitlements(identity.userId);
  const existingModules = active.map((row) => row.module);
  const modulePrices = Object.fromEntries(
    plans
      .filter((item) => ["DSA", "PRACTICE"].includes(item.code))
      .map((item) => [item.code, item.amount]),
  );
  const { amount: originalAmount, missingModules } = calculatePremiumAmount({
    plan,
    existingModules,
    modulePrices,
  });
  if (!missingModules.length) {
    sendJson(response, 409, {
      code: "ALREADY_OWNED",
      message: "You already have access to every module in this plan.",
    });
    return true;
  }
  if (originalAmount < 1) {
    sendJson(response, 503, {
      code: "INVALID_PLAN_CONFIGURATION",
      message: "This plan price is not configured correctly. Please contact support.",
    });
    return true;
  }
  const unavailable = () => {
    sendJson(response, 409, { code: "COUPON_UNAVAILABLE", message: "Coupon unavailable for this purchase." });
    return true;
  };
  let coupon;
  if (preview || body.couponCode !== undefined) {
    const key = normalizeCoupon(body.couponCode);
    coupon = key && quoteCoupon(await PremiumCoupon.findOne({ code: key }).lean(), code, originalAmount);
    if (!coupon) return unavailable();
  }
  const amount = originalAmount - (coupon?.discount || 0);
  if (body.amount !== (preview ? originalAmount : amount) || body.validityDays !== (plan.validityDays ?? null) ||
      !Array.isArray(body.modules) || body.modules.join(",") !== missingModules.join(",")) {
    sendJson(response, 409, { code: "QUOTE_CHANGED", message: "Your price, access or validity changed. Refresh plans before checkout." });
    return true;
  }

  if (preview) {
    sendJson(response, 200, { coupon, amount });
    return true;
  }
  const pending = await Payment.findOne({
    userId: identity.userId,
    status: { $in: ["created", "authorized"] },
    modulesToGrant: { $in: missingModules },
  }).lean();
  if (pending) {
    sendJson(response, 409, {
      code: "PAYMENT_PENDING",
      message: "Finish or cancel your existing payment before starting another.",
    });
    return true;
  }

  const { keyId } = getRazorpayConfig();
  const receipt = `cs_${crypto.randomUUID().replace(/-/g, "")}`;
  const order = await razorpayRequest("/orders", {
    method: "POST",
    body: {
      amount,
      currency: plan.currency,
      receipt,
      notes: {
        userId: identity.userId.toString(),
        planCode: code,
        modules: missingModules.join(","),
      },
    },
  });
  if (!validId(order.id) || order.amount !== amount || order.currency !== plan.currency ||
      order.receipt !== receipt || order.status !== "created") {
    throw Object.assign(new Error("Razorpay returned an unexpected order."), { statusCode: 502 });
  }
  const fields = {
    coupon,
    userId: identity.userId,
    validityDays: plan.validityDays ?? null,
    planCode: code,
    modulesToGrant: missingModules,
    amount,
    currency: plan.currency,
    orderId: order.id,
    receipt,
    status: "created",
  };
  if (coupon) {
    if (!await saveDiscountedOrder(fields)) return unavailable();
  } else await Payment.create(fields);

  sendJson(response, 201, {
    keyId,
    coupon,
    orderId: order.id,
    amount,
    currency: plan.currency,
    plan: planResponse(plan),
    modulesToGrant: missingModules,
  });
  return true;
  } finally {
    orderCreationLocks.delete(userKey);
  }
};

const handleVerifyPayment = async (request, response, sendJson) => {
  const identity = await getUserIdentity(request, response, sendJson);
  if (!identity) return true;
  const body = await readJson(request);
  const { razorpay_order_id: orderId, razorpay_payment_id: paymentId,
    razorpay_signature: signature } = body || {};
  if (!validId(orderId) || !validId(paymentId)) {
    sendJson(response, 400, { message: "Invalid payment identifiers." });
    return true;
  }
  const { keySecret } = getRazorpayConfig();
  const payment = await Payment.findOne({
    userId: identity.userId,
    orderId,
  });

  if (!payment || !verifyRazorpaySignature({
    orderId: payment.orderId,
    paymentId,
    signature,
    secret: keySecret,
  })) {
    sendJson(response, 400, {
      code: "INVALID_PAYMENT_SIGNATURE",
      message: "Payment verification failed. No premium access was granted.",
    });
    return true;
  }

  if (!unsettled.includes(payment.status) &&
      (payment.status !== "captured" || payment.paymentId !== paymentId)) {
    sendJson(response, 409, {
      code: "PAYMENT_NOT_ACTIVE",
      message: "This payment is no longer eligible for access activation.",
    });
    return true;
  }

  const paymentDetails = await razorpayRequest(
    `/payments/${encodeURIComponent(paymentId)}`,
  );
  if (!matchesOrder(payment, paymentDetails, paymentId)) {
    sendJson(response, 400, {
      code: "PAYMENT_DETAILS_MISMATCH",
      message: "Payment details did not match the created order.",
    });
    return true;
  }

  // An order can have several attempts. Only reconciliation can establish that all failed.
  if (paymentDetails.status === "failed") {
    sendJson(response, 202, { code: "PAYMENT_PENDING", message: "Checking other attempts on this order." });
    return true;
  }
  if (paymentDetails.status === "authorized") {
    await Payment.updateOne(
      { _id: payment._id, status: { $in: ["created", "authorized"] } },
      { $set: { status: "authorized", paymentId } },
    );
    sendJson(response, 202, {
      code: "PAYMENT_PENDING",
      message: "Payment is awaiting capture confirmation.",
    });
    return true;
  }

  if (!await applyPayment(payment, paymentDetails)) {
    sendJson(response, 409, { code: "PAYMENT_NOT_ACTIVE", message: "Payment is not active." });
    return true;
  }
  const access = await getPaidEntitlements(identity.userId).catch(() => null);
  sendJson(response, 200, {
    message: "Payment verified.",
    access: access?.map((row) => row.module) ?? null,
    accessPending: !access,
  });
  return true;
};

const handleRecovery = async (request, response, sendJson, cancel) => {
  const identity = await getUserIdentity(request, response, sendJson);
  if (!identity) return true;
  const body = await readJson(request);
  const orderId = typeof body.orderId === "string" ? body.orderId.trim() : "";
  const send = (status, payload) => { sendJson(response, status, payload); return true; };
  const payment = validId(orderId) && await Payment.findOne({ userId: identity.userId, orderId });
  if (!payment) return send(404, { message: "Order not found." });
  const latest = async () => {
    const row = await Payment.findById(payment._id);
    return send(200, { status: row.status, orderId });
  };
  if (!unsettled.includes(payment.status)) return latest();
  const pending = () => send(202, { orderId, status: "pending",
    message: "Payment confirmation pending. Do not pay again." });
  const list = await razorpayRequest("/orders/" + orderId + "/payments");
  if (!Array.isArray(list.items) || list.count !== list.items.length ||
      list.items.some(item => !matchesOrder(payment, item, item?.id))) return pending();
  const paid = list.items.find(isCaptured) || list.items.find(isFullRefund);
  if (paid) {
    await applyPayment(payment, paid);
    return latest();
  }
  // Never resume or cancel a checkout while funds may be in flight.
  if (list.items.some(item => item.status !== "failed")) return pending();
  if (payment.status === "authorized" && !list.items.some(item => item.id === payment.paymentId)) return pending();
  const order = await razorpayRequest("/orders/" + orderId);
  if (order.id !== orderId || order.amount !== payment.amount || order.currency !== payment.currency ||
      order.amount_paid !== 0 || order.attempts !== list.items.length ||
      order.status !== (list.items.length ? "attempted" : "created")) return pending();
  if (payment.status !== "created" && payment.status !== "authorized") return latest();
  if (cancel || list.items.length) {
    await Payment.updateOne({ _id: payment._id, status: payment.status,
      ...(payment.status === "authorized" && { paymentId: payment.paymentId }) },
      { $set: { status: list.items.length ? "failed" : "cancelled" } });
    return latest();
  }
  if (body.resume === true) {
    const active = await getPaidEntitlements(identity.userId);
    if (active.some(row => payment.modulesToGrant.includes(row.module))) {
      return send(409, { message: "Access has changed. Cancel this unpaid order and review your plans." });
    }
    return send(200, { status: "unpaid", checkout: {
      keyId: getRazorpayConfig().keyId, orderId, amount: payment.amount, currency: payment.currency,
      coupon: payment.coupon,
      plan: { name: payment.planCode + " Premium", code: payment.planCode, validityDays: payment.validityDays ?? null },
      modulesToGrant: payment.modulesToGrant,
    } });
  }
  return send(200, { status: "unpaid", orderId });
};

const handleMemberContent = async (request, response, sendJson, pathname) => {
  const interview = pathname === "/api/premium/interview";
  const roadmap = pathname === "/api/premium/roadmaps";
  const library = interview || roadmap || pathname === "/api/premium/library";
  const identity = await getUserIdentity(request, response, sendJson);
  if (!identity) return true;
  const grants = await (library ? getActiveEntitlements : getPaidEntitlements)(identity.userId);
  const now = Date.now();
  const active = grants.filter(row => isEntitlementCurrent(row, new Date(now)));
  const modules = active.map(row => row.module);
  if (library && !modules.length) {
    sendJson(response, 403, { code: "PREMIUM_REQUIRED", message: "An active Premium membership is required." });
    return true;
  }
  if (roadmap && request.method === "POST") {
    const result = await checkRoadmapAnswer(identity.userId, modules, await readJson(request));
    sendJson(response, result ? 200 : 400, result || { message: "Choose an available lesson and answer." });
    return true;
  }
  if (interview && request.method === "PUT") {
    const saved = await markInterviewQuestion(identity.userId, await readJson(request));
    sendJson(response, saved ? 200 : 400, { saved });
    return true;
  }
  const expiry = Math.min(...active.filter(row => row.expiresAt).map(row => +new Date(row.expiresAt)));
  const items = library && await premiumLibrary(identity.userId, modules, roadmap);
  sendJson(response, 200, {
    account: String(identity.userId),
    modules,
    ...(interview && { questions: await interviewQuestions(identity.userId) }),
    ...(library && {
      items: roadmap ? items.map(roadmapExercise) : items,
      ...(roadmap && { lessons: await roadmapLessons(identity.userId, modules) }),
      paidMember: active.some(row => !row.trial),
      trialExpiresAt: active.find(row => row.trial)?.expiresAt,
    }),
    recheckAfterMs: Number.isFinite(expiry) ? expiry - now : null,
  });
  return true;
};

async function trialSettings() {
  return await TrialSettings.findById("premium").lean() || { enabled: false, days: 7 };
}

async function handleTrial(request, response, sendJson, admin) {
  const identity = await (admin ? getAdminIdentity : getUserIdentity)(request, response, sendJson);
  if (!identity) return true;
  const body = await readJson(request);
  if (admin) {
    if (typeof body?.enabled !== "boolean" || !Number.isInteger(body.days) || body.days < 1 || body.days > 30) {
      sendJson(response, 400, { message: "Choose a trial duration of 1 to 30 days." });
      return true;
    }
    const settings = await TrialSettings.findByIdAndUpdate("premium",
      { $set: { enabled: body.enabled, days: body.days } }, { upsert: true, new: true, runValidators: true });
    sendJson(response, 200, { settings });
    return true;
  }
  const settings = await trialSettings();
  if (!settings.enabled || settings.days !== body?.days || await Payment.exists({
    userId: identity.userId, status: { $in: ["created", "authorized", "captured", "refund_pending", "refunded"] },
  })) {
    sendJson(response, 409, { message: "Trial eligibility changed. Refresh your plans." });
    return true;
  }
  const startedAt = new Date();
  const expiresAt = new Date(+startedAt + settings.days * 86400000);
  try {
    await PremiumTrial.create({ _id: identity.userId, startedAt, expiresAt });
    sendJson(response, 201, { startedAt, expiresAt });
  } catch (error) {
    if (error.code !== 11000) throw error;
    sendJson(response, 409, { message: "You have already started a trial." });
  }
  return true;
}

const handleMyAccess = async (request, response, sendJson) => {
  const identity = await getUserIdentity(request, response, sendJson);
  if (!identity) return true;
  const [entitlements, payments, outstanding, expired, purchases, trial, settings] = await Promise.all([
    getPaidEntitlements(identity.userId),
    Payment.find({ userId: identity.userId }).sort({ createdAt: -1 }).limit(50).lean(),
    Payment.find({ userId: identity.userId, status: { $in: ["created", "authorized"] } }).lean(),
    Entitlement.find({ userId: identity.userId, status: "active", expiresAt: { $lte: new Date(), $ne: null } }).lean(),
    Payment.find({ userId: identity.userId, status: { $in: ["captured", "refund_pending", "refunded"] } })
      .sort({ createdAt: -1 }).lean(),
    PremiumTrial.findById(identity.userId).lean(), trialSettings(),
  ]);
  // Keep purchases reachable even after many failed or cancelled checkout attempts.
  const history = new Map([...payments, ...purchases].map(row => [row.orderId, row]));
  const remaining = trial ? +trial.expiresAt - Date.now() : 0;
  sendJson(response, 200, {
    trial: trial ? { status: remaining > 0 ? "active" : "expired", expiresAt: trial.expiresAt,
      remainingMs: Math.max(0, remaining) }
      : settings.enabled && !purchases.length && !outstanding.length ? { status: "eligible", days: settings.days } : null,
    modules: MODULES.map((module) => {
      const current = entitlements.find((row) => row.module === module);
      const entitlement = current || expired.find(row => row.module === module);
      return {
        module,
        active: Boolean(current),
        expired: Boolean(!current && entitlement),
        purchaseDate: entitlement?.purchaseDate || null,
        expiresAt: entitlement?.expiresAt || null,
      };
    }),
    payments: Array.from(history.values(), paymentResponse),
    pending: outstanding.map(paymentResponse),
  });
  return true;
};

const handlePlans = async (response, sendJson) => {
  const plans = await seedPremiumPlans();
  sendJson(response, 200, {
    items: plans.filter(plan => plan.active).map(plan => ({
      ...planResponse(plan),
      ...(plan.code === "COMPLETE" && {
        modulePrices: Object.fromEntries(plans.filter(p => MODULES.includes(p.code)).map(p => [p.code, p.amount])),
      }),
    })),
  });
  return true;
};

const awaitingReview = {
  status: "captured", "refundRequest.requestedAt": { $exists: true },
  "refundRequest.declinedAt": { $exists: false },
};

const handleAdminOverview = async (request, response, sendJson, url) => {
  if (!await getAdminIdentity(request, response, sendJson)) return true;
  const search = literalPattern(url.searchParams.get("search"));
  const userQuery = search
    ? {
        $or: [
          { email: { $regex: search, $options: "i" } },
          { name: { $regex: search, $options: "i" } },
        ],
      }
    : {};
  const users = await User.find(userQuery)
    .select("_id name email")
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  const userIds = users.map((user) => user._id);
  const [entitlements, payments, revenueRows, plans, requests, coupons, settings, activeTrials] = await Promise.all([
    Entitlement.find({ userId: { $in: userIds } }).lean(),
    Payment.find({ userId: { $in: userIds } })
      .sort({ createdAt: -1 })
      .limit(200)
      .lean(),
    Payment.aggregate([
      { $match: { status: { $in: ["captured", "refund_pending", "refunded"] } } },
      {
        $group: {
          _id: "$status",
          amount: { $sum: { $subtract: ["$amount", { $ifNull: ["$amountRefunded", 0] }] } },
          count: { $sum: 1 },
        },
      },
    ]),
    seedPremiumPlans(),
    Payment.find(awaitingReview).sort({ "refundRequest.requestedAt": 1 }).limit(50)
      .populate("userId", "email").lean(),
    PremiumCoupon.find().sort({ createdAt: -1 }).lean(),
    trialSettings(), PremiumTrial.countDocuments({ expiresAt: { $gt: new Date() } }),
  ]);
  const entitlementByUser = new Map();
  for (const entitlement of entitlements) {
    if (!entitlementByUser.has(entitlement.userId.toString())) {
      entitlementByUser.set(entitlement.userId.toString(), []);
    }
    entitlementByUser.get(entitlement.userId.toString()).push(entitlement);
  }
  const captured = revenueRows.find((row) => row._id === "captured");
  const pending = revenueRows.find(row => row._id === "refund_pending");
  const refunded = revenueRows.find((row) => row._id === "refunded");

  sendJson(response, 200, {
    coupons,
    trial: { ...settings, activeTrials },
    refundRequests: requests.map(row => ({
      ...paymentResponse(row), user: row.userId?.email || "Account unavailable",
    })),
    summary: {
      dsaSubscribers: entitlements.filter(
        (row) => row.module === "DSA" && isEntitlementCurrent(row),
      ).length,
      practiceSubscribers: entitlements.filter(
        (row) => row.module === "PRACTICE" && isEntitlementCurrent(row),
      ).length,
      completeSubscribers: users.filter((user) => {
        const modules = new Set(
          (entitlementByUser.get(user._id.toString()) || [])
            .filter((row) => isEntitlementCurrent(row))
            .map((row) => row.module),
        );
        return modules.has("DSA") && modules.has("PRACTICE");
      }).length,
      successfulPayments: captured?.count || 0,
      failedPayments: payments.filter((row) => row.status === "failed").length,
      refundedPayments: refunded?.count || 0,
      revenue: (captured?.amount || 0) + (pending?.amount || 0),
    },
    users: users.map((user) => ({
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      entitlements: (entitlementByUser.get(user._id.toString()) || []).map(
        (row) => ({
          module: row.module,
          purchaseId: row.purchaseId,
          status: row.status === "active" && !isEntitlementCurrent(row) ? "expired" : row.status,
          purchaseDate: row.purchaseDate,
          expiresAt: row.expiresAt,
        }),
      ),
    })),
    payments: payments.map((payment) => ({
      ...paymentResponse(payment),
      userId: payment.userId.toString(),
      user: users.find(
        (user) => user._id.toString() === payment.userId.toString(),
      )?.email || "",
    })),
    plans: plans.map(planResponse),
  });
  return true;
};

async function changeExpiry(request, response, sendJson) {
  if (!await getAdminIdentity(request, response, sendJson)) return true;
  const { userId, module, purchaseId, expiresAt, previous } = await readJson(request);
  const validDate = value => value === null || (typeof value === "string" &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
  if (typeof userId !== "string" || !/^[a-f0-9]{24}$/.test(userId) || !MODULES.includes(module) ||
      !validId(purchaseId) || !validDate(expiresAt) || !validDate(previous)) {
    sendJson(response, 400, { message: "Invalid membership or expiry." });
    return true;
  }
  const paid = await Payment.exists({ userId, orderId: purchaseId, modulesToGrant: module, status: "captured" });
  const updated = paid && await Entitlement.findOneAndUpdate(
    { userId, module, purchaseId, status: "active", expiresAt: previous },
    { $set: { expiresAt } }, { new: true, runValidators: true });
  if (!updated) sendJson(response, 409, { message: "Access changed or payment is not active. Reload subscribers." });
  else sendJson(response, 200, { expiresAt: updated.expiresAt });
  return true;
}

const handlePlanUpdate = async (request, response, sendJson, planCode) => {
  if (!await getAdminIdentity(request, response, sendJson)) return true;
  const code = decodeURIComponent(planCode).toUpperCase();
  const body = await readJson(request);
  const updates = {};

  if ("validityDays" in body) {
    const days = body.validityDays;
    if (days !== null && (!Number.isSafeInteger(days) || days < 1 || days > 36500)) {
      sendJson(response, 400, { message: "Choose lifetime or 1–36500 whole days." });
      return true;
    }
    updates.validityDays = days;
  }

  if ("amount" in body) {
    const amount = body.amount;
    if (!Number.isSafeInteger(amount) || amount < 100 || amount > 100000000) {
      sendJson(response, 400, {
        message: "Plan amount must be a whole number of paise within the allowed range.",
      });
      return true;
    }
    updates.amount = amount;
  }

  if ("features" in body) {
    if (
      !Array.isArray(body.features) ||
      body.features.length > 20 ||
      body.features.some(
        (feature) => typeof feature !== "string" || !feature.trim() || feature.length > 200,
      )
    ) {
      sendJson(response, 400, { message: "Plan features must be a list of short text values." });
      return true;
    }
    updates.features = body.features.map((feature) => feature.trim());
  }

  if ("active" in body) {
    if (typeof body.active !== "boolean") {
      sendJson(response, 400, { message: "Plan active must be a boolean." });
      return true;
    }
    updates.active = body.active;
  }

  if (!Object.keys(updates).length) {
    sendJson(response, 400, { message: "Provide an amount, feature list, or active status." });
    return true;
  }

  const plan = await PremiumPlan.findOneAndUpdate(
    { code },
    { $set: updates },
    { new: true, runValidators: true },
  );
  if (!plan) {
    sendJson(response, 404, { message: "Premium plan not found." });
    return true;
  }
  sendJson(response, 200, { plan: planResponse(plan) });
  return true;
};

async function handleRefundRequest(request, response, sendJson, id, decline = false) {
  const identity = await (decline ? getAdminIdentity : getUserIdentity)(request, response, sendJson);
  if (!identity) return true;
  const body = await readJson(request);
  const value = decline ? body?.reply : body?.reason;
  if (typeof value !== "string" || !value.trim() || value.length > 500) {
    sendJson(response, 400, { message: "Enter a reason of up to 500 characters." });
    return true;
  }
  const filter = decline ? { ...awaitingReview, paymentId: id } : {
    userId: identity.userId, orderId: id, status: "captured",
    paymentId: { $type: "string", $ne: "" }, refundRequest: { $exists: false },
  };
  const update = decline
    ? { "refundRequest.reply": value.trim(), "refundRequest.declinedAt": new Date() }
    : { refundRequest: { reason: value.trim(), requestedAt: new Date() } };
  const payment = await Payment.findOneAndUpdate(filter, { $set: update }, { new: true, runValidators: true });
  if (!payment) {
    sendJson(response, 409, { message: "This order is no longer available for that action. Refresh payment history." });
  } else {
    sendJson(response, decline ? 200 : 201, { payment: paymentResponse(payment) });
  }
  return true;
}

const handleRefund = async (request, response, sendJson, paymentId, review = false) => {
  if (!await getAdminIdentity(request, response, sendJson)) return true;
  const attempt = crypto.randomUUID();
  const payment = await Payment.findOneAndUpdate(
    { paymentId: decodeURIComponent(paymentId), ...(review ? awaitingReview :
      { status: "captured", refundRequest: { $exists: false } }) },
    { $set: { status: "refund_pending", refundId: attempt } },
    { new: true },
  );
  if (!payment) {
    sendJson(response, 409, { message: "No captured payment available for refund." });
    return true;
  }

  const claim = { _id: payment._id, status: "refund_pending", refundId: attempt };
  let refund;
  try {
    refund = await razorpayRequest(
      "/payments/" + encodeURIComponent(payment.paymentId) + "/refund",
      { method: "POST", body: { notes: { attempt } } },
    );
  } catch (error) {
    // An ambiguous transport failure may have reached the provider. Keep the claim.
    if ([400, 401, 403, 404, 422].includes(error.providerStatus)) {
      await Payment.updateOne(claim, { $set: { status: "captured" }, $unset: { refundId: 1 } });
    }
    throw error;
  }
  if (!validId(refund.id) || refund.payment_id !== payment.paymentId) {
    throw Object.assign(new Error("Refund requires reconciliation."), { statusCode: 502 });
  }
  if (refund.status === "failed") {
    await Payment.updateOne(claim, { $set: { status: "captured" }, $unset: { refundId: 1 } });
    sendJson(response, 502, { message: "Refund failed." });
    return true;
  }
  await Payment.updateOne(claim, { $set: { refundId: refund.id } });
  if (refund.status === "processed") {
    await reconcileRefund(payment.paymentId);
  }
  sendJson(response, 202, {
    message: "Refund requested. Access updates upon full refund confirmation.",
    payment: paymentResponse(await Payment.findById(payment._id)),
  });
  return true;
};

async function reconcileRefund(id) {
  if (!validId(id)) throw new Error("Missing refund payment ID.");
  const details = await razorpayRequest("/payments/" + id);
  if (details.id !== id || !validId(details.order_id)) throw new Error("Invalid refund payment.");
  const payment = await Payment.findOne({ orderId: details.order_id });
  if (!payment || payment.status === "refunded") return;
  if (!matchesOrder(payment, details, id) || !(details.amount_refunded > 0) ||
      !(isCaptured(details) || isFullRefund(details))) {
    throw new Error("Refund confirmation unavailable.");
  }
  await applyPayment(payment, details);
}

const processWebhook = async (event, eventId) => {
  const eventRecord = await WebhookEvent.findOneAndUpdate(
    { eventId },
    {
      $setOnInsert: {
        eventId,
        eventType: event.event,
        processed: false,
      },
    },
    { upsert: true, new: true },
  );
  if (eventRecord.processed) {
    return;
  }

  const entity = event.payload?.payment?.entity;
  const refund = event.payload?.refund?.entity;
  if (["payment.captured", "order.paid", "payment.failed"].includes(event.event)) {
    if (!validId(entity?.order_id) || !validId(entity.id)) throw new Error("Missing payment IDs.");
    const payment = await Payment.findOne({ orderId: entity.order_id });
    if (payment && matchesOrder(payment, entity, entity.id)) {
      if (event.event === "payment.failed" && entity.status === "failed") {
        await Payment.updateOne(
          { _id: payment._id, status: "created" },
          { $set: { failureReason: "An attempt failed. Check the order for other attempts." } },
        );
      } else if (event.event !== "payment.failed" && unsettled.includes(payment.status)) {
        // Signed events can be delayed. Consult the latest payment before granting.
        const details = await razorpayRequest("/payments/" + entity.id);
        if (!matchesOrder(payment, details, entity.id) ||
            !(isCaptured(details) || isFullRefund(details))) {
          throw new Error("Capture confirmation unavailable.");
        }
        await applyPayment(payment, details);
      }
    }
  } else if (["refund.processed", "payment.refunded"].includes(event.event)) {
    await reconcileRefund(refund?.payment_id || entity?.id);
  } else if (event.event === "refund.failed" && refund?.status === "failed" &&
             validId(refund.id) && validId(refund.payment_id)) {
    const ids = [refund.id];
    if (validId(refund.notes?.attempt)) ids.push(refund.notes.attempt);
    await Payment.updateOne(
      { paymentId: refund.payment_id, status: "refund_pending", refundId: { $in: ids } },
      { $set: { status: "captured" }, $unset: { refundId: 1 } },
    );
  }

  eventRecord.processed = true;
  eventRecord.processedAt = new Date();
  eventRecord.error = "";
  await eventRecord.save();
};

const handleWebhook = async (request, response, sendJson) => {
  const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || "").trim();
  if (!webhookSecret) {
    sendJson(response, 503, {
      message: "Razorpay webhooks are not configured on this server.",
    });
    return true;
  }

  const rawBody = await readBytes(request);
  const signature = request.headers["x-razorpay-signature"];
  if (
    !verifyRazorpayWebhookSignature({
      payload: rawBody,
      signature,
      secret: webhookSecret,
    })
  ) {
    sendJson(response, 400, { message: "Invalid Razorpay webhook signature." });
    return true;
  }

  getRazorpayConfig();
  const eventId = String(request.headers["x-razorpay-event-id"] || "").trim();
  if (!eventId) {
    sendJson(response, 400, { message: "Razorpay event ID is required." });
    return true;
  }

  let event;
  try { event = JSON.parse(rawBody.toString("utf8")); } catch { /* rejected below */ }
  if (typeof event?.event !== "string" || !event.event) {
    sendJson(response, 400, { message: "Invalid webhook event." });
    return true;
  }
  await processWebhook(event, eventId);
  sendJson(response, 200, { received: true });
  return true;
};

export const handlePremiumRequest = async (
  request,
  response,
  pathname,
  url,
  sendJson,
) => {
  const isAdminAuthRoute = [
    "/api/admin/login",
    "/api/admin/logout",
  ].includes(pathname);
  if (!pathname.startsWith("/api/premium/") && !isAdminAuthRoute) {
    return false;
  }

  if (request.method === "GET" && pathname === "/api/premium/plans") {
    return handlePlans(response, sendJson);
  }
  if (
    request.method === "POST" &&
    ["/api/admin/login", "/api/premium/admin/login"].includes(pathname)
  ) {
    return handleAdminLogin(request, response, sendJson);
  }
  if (
    request.method === "POST" &&
    ["/api/admin/logout", "/api/premium/admin/logout"].includes(pathname)
  ) {
    await endSession(request, response, "admin");
    sendJson(response, 200, { message: "Administrator signed out." });
    return true;
  }
  if (
    request.method === "POST" &&
    pathname === "/api/premium/webhook"
  ) {
    return handleWebhook(request, response, sendJson);
  }
  if (request.method === "PATCH" && pathname === "/api/premium/admin/trial") {
    return handleTrial(request, response, sendJson, true);
  }
  if (request.method === "POST" && pathname === "/api/premium/trial") {
    return handleTrial(request, response, sendJson, false);
  }
  if (["POST", "PATCH"].includes(request.method) && pathname === "/api/premium/admin/coupons") {
    return manageCoupon(request, response, sendJson);
  }
  if (request.method === "POST" && ["/api/premium/create-order", "/api/premium/quote-coupon"].includes(pathname)) {
    return handleCreateOrder(request, response, sendJson, pathname.endsWith("/quote-coupon"));
  }
  if (
    request.method === "POST" &&
    pathname === "/api/premium/verify-payment"
  ) {
    return handleVerifyPayment(request, response, sendJson);
  }
  if (
    request.method === "POST" &&
    ["/api/premium/cancel-order", "/api/premium/check-order"].includes(pathname)
  ) {
    return handleRecovery(request, response, sendJson, pathname.endsWith("/cancel-order"));
  }
  const receipt = pathname.match(/^\/api\/premium\/receipts\/([a-zA-Z0-9_-]{1,100})$/);
  if (request.method === "GET" && receipt) {
    const identity = await getUserIdentity(request, response, sendJson);
    if (!identity) return true;
    const payment = await Payment.findOne({ userId: identity.userId, orderId: receipt[1] }).lean();
    if (!payment || !hasReceipt(payment)) {
      sendJson(response, 404, { message: "Receipt unavailable." });
      return true;
    }
    const pdf = await paymentReceipt(payment);
    response.writeHead(200, {
      "Content-Type": "application/pdf",
      "Content-Disposition": 'attachment; filename="CodeSnipers-' + receipt[1] + '.pdf"',
      "Cache-Control": "private, no-store",
    });
    response.end(pdf);
    return true;
  }
  if ((["GET", "POST"].includes(request.method) && pathname === "/api/premium/roadmaps") ||
      (request.method === "GET" && ["/api/premium/profile-badge", "/api/premium/library", "/api/premium/interview"].includes(pathname)) ||
      (request.method === "PUT" && pathname === "/api/premium/interview")) {
    return handleMemberContent(request, response, sendJson, pathname);
  }
  if (
    request.method === "GET" &&
    pathname === "/api/premium/my-access"
  ) {
    return handleMyAccess(request, response, sendJson);
  }
  if (
    request.method === "GET" &&
    pathname === "/api/premium/admin/overview"
  ) {
    return handleAdminOverview(request, response, sendJson, url);
  }

  const planMatch = pathname.match(/^\/api\/premium\/admin\/plans\/([^/]+)$/);
  if (request.method === "PATCH" && pathname === "/api/premium/admin/expiry") {
    return changeExpiry(request, response, sendJson);
  }
  if (request.method === "PATCH" && planMatch) {
    return handlePlanUpdate(request, response, sendJson, planMatch[1]);
  }

  const studentRequest = pathname.match(/^\/api\/premium\/refund-requests\/([a-zA-Z0-9_-]{1,100})$/);
  if (request.method === "POST" && studentRequest) {
    return handleRefundRequest(request, response, sendJson, studentRequest[1]);
  }
  const decision = pathname.match(/^\/api\/premium\/admin\/refund-requests\/([a-zA-Z0-9_-]{1,100})\/(approve|decline)$/);
  if (request.method === "POST" && decision) {
    return decision[2] === "approve"
      ? handleRefund(request, response, sendJson, decision[1], true)
      : handleRefundRequest(request, response, sendJson, decision[1], true);
  }
  const refundMatch = pathname.match(
    /^\/api\/premium\/admin\/payments\/([^/]+)\/refund$/,
  );
  if (request.method === "POST" && refundMatch) {
    return handleRefund(request, response, sendJson, refundMatch[1]);
  }

  sendJson(response, 404, { message: "Premium API route not found." });
  return true;
};

export const supportedPremiumModules = MODULES;
