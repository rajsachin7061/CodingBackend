/* eslint-env node */
import crypto from "node:crypto";
import { readSessionToken, writeSessionCookie } from "./sessionCookies.js";
import {
  AuthSession,
  Entitlement,
  Payment,
  PremiumTrial,
  User,
} from "./db.js";

function sessionLifetime() {
  const days = Number(process.env.AUTH_SESSION_TTL_DAYS || 30);
  return (Number.isFinite(days) && days > 0 ? days : 30) * 86400000;
}

const hashToken = (token) =>
  crypto.createHash("sha256").update(token).digest("hex");

export const isEntitlementCurrent = (entitlement, now = new Date()) =>
  Boolean(
    entitlement &&
      entitlement.status === "active" &&
      (!entitlement.expiresAt || new Date(entitlement.expiresAt) > now),
  );

const createAuthSession = async ({
  userId = null,
  role,
  adminUsername = "",
}) => {
  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + sessionLifetime());
  await AuthSession.create({
    tokenHash: hashToken(token),
    cookieVersion: 1,
    userId,
    role,
    adminUsername,
    expiresAt,
  });

  return { token, expiresAt };
};

export async function endSession(request, response, role) {
  const token = readSessionToken(request, role);
  if (token) await AuthSession.deleteOne({ tokenHash: hashToken(token), role, cookieVersion: 1 });
  writeSessionCookie(request, response, role);
}

export async function startSession(request, response, options) {
  const { role } = options;
  const previous = readSessionToken(request, role);
  if (previous) await AuthSession.deleteOne({ tokenHash: hashToken(previous), role, cookieVersion: 1 });
  if (role === "user" && readSessionToken(request, "admin")) {
    await endSession(request, response, "admin");
  }
  const session = await createAuthSession(options);
  writeSessionCookie(request, response, role, session);
  return { expiresAt: session.expiresAt };
}

export const getRequestIdentity = async (request, explicitRole) => {
  const role = explicitRole || (request.headers["x-session-role"] === "admin" ? "admin" : "user");
  const token = readSessionToken(request, role);
  if (!token) return null;
  const session = await AuthSession.findOne({
    tokenHash: hashToken(token), role, cookieVersion: 1,
    expiresAt: { $gt: new Date() },
  }).lean();

  if (!session) {
    return null;
  }

  if (session.role === "admin") {
    return {
      role: "admin",
      adminUsername: session.adminUsername,
      sessionId: session._id,
    };
  }

  const user = await User.findById(session.userId);
  if (!user || user.blocked) {
    await AuthSession.deleteOne({ _id: session._id });
    return null;
  }

  return {
    role: "user",
    userId: user._id,
    user,
    email: user.email,
    sessionId: session._id,
  };
};

export async function getPaidEntitlements(userId) {
  if (!userId) return [];
  const rows = await Entitlement.find({ userId, status: "active" })
    .sort({ createdAt: 1 }).lean();
  const current = rows.filter(row => isEntitlementCurrent(row) &&
    ["DSA", "PRACTICE"].includes(row.module) && row.paymentId && row.purchaseId);
  if (!current.length) return [];

  // Keep access while a requested refund awaits provider confirmation.
  const payments = await Payment.find({
    userId, status: { $in: ["captured", "refund_pending"] },
    orderId: { $in: current.map(row => row.purchaseId) },
  }).select("orderId paymentId modulesToGrant").lean();
  return current.filter(row => payments.some(payment =>
    payment.orderId === row.purchaseId && payment.paymentId === row.paymentId &&
    payment.modulesToGrant?.includes(row.module)));
}

// Trial access is for content only. Checkout, receipts and member badges use paid grants.
export async function getActiveEntitlements(userId) {
  if (!userId) return [];
  const [paid, trial] = await Promise.all([
    getPaidEntitlements(userId), PremiumTrial.findById(userId).lean(),
  ]);
  const now = new Date();
  if (!trial || !(trial.startedAt <= now && trial.expiresAt > now)) return paid;
  return paid.concat(["DSA", "PRACTICE"].filter(module => !paid.some(row => row.module === module))
    .map(module => ({ module, status: "active", trial: true, expiresAt: trial.expiresAt })));
}

export const hasPremiumAccess = async (userId, moduleName) =>
  (await getActiveEntitlements(userId)).some(row => row.module === moduleName);

export const requirePremiumModule = (moduleName) => async (request) => {
  const identity = await getRequestIdentity(request);

  if (!identity) {
    return {
      allowed: false,
      statusCode: 403,
      body: {
        code: "PREMIUM_REQUIRED",
        message: `Active ${moduleName} premium access is required.`,
        module: moduleName,
      },
    };
  }

  if (
    identity.role !== "admin" &&
    (identity.role !== "user" ||
      !(await hasPremiumAccess(identity.userId, moduleName)))
  ) {
    return {
      allowed: false,
      statusCode: 403,
      body: {
        code: "PREMIUM_REQUIRED",
        message: `Active ${moduleName} premium access is required.`,
        module: moduleName,
      },
    };
  }

  return { allowed: true, identity };
};

export const getRequestEntitlementModules = async (request) => {
  const identity = await getRequestIdentity(request);

  if (!identity) {
    return { identity: null, modules: [] };
  }
  if (identity.role === "admin") {
    return { identity, modules: ["DSA", "PRACTICE"] };
  }
  if (identity.role !== "user") {
    return { identity: null, modules: [] };
  }

  const rows = await getActiveEntitlements(identity.userId);
  return { identity, modules: rows.map(row => row.module) };
};
