import { Payment, PremiumCoupon } from "./db.js";

export function normalizeCoupon(code) {
  return typeof code === "string" && /^[a-z0-9_-]{3,32}$/i.test(code.trim())
    ? code.trim().toUpperCase() : "";
}

export function couponDefinition(body, now = Date.now()) {
  const code = normalizeCoupon(body?.code);
  const { kind, value, plan, maxOrders = null } = body || {};
  const expiresAt = typeof body?.expiresAt === "string" && new Date(body.expiresAt);
  if (!code || !["fixed", "percent"].includes(kind) ||
      !Number.isSafeInteger(value) || value < 1 || value > (kind === "percent" ? 99 : 100000000) ||
      !["ALL", "DSA", "PRACTICE", "COMPLETE"].includes(plan) || !(expiresAt > now) ||
      (maxOrders !== null && (!Number.isSafeInteger(maxOrders) || maxOrders < 1))) return null;
  return { code, kind, value, plan, expiresAt, maxOrders };
}

// Amounts and fixed discounts are integer paise. Upgrade credit has already been applied.
export function quoteCoupon(coupon, plan, amount, now = Date.now()) {
  if (!coupon?.active || !(coupon.expiresAt > now) ||
      (coupon.plan !== "ALL" && coupon.plan !== plan) ||
      (coupon.maxOrders != null && coupon.orders >= coupon.maxOrders)) return null;
  const discount = coupon.kind === "percent" ? Math.round(amount * coupon.value / 100) : coupon.value;
  if (!Number.isSafeInteger(discount) || discount < 1 || amount - discount < 100) return null;
  return { code: coupon.code, originalAmount: amount, discount };
}

// A Razorpay order can be resumed or captured late. Count issued orders once,
// including cancelled orders, and never consume a slot for a preview.
export async function saveDiscountedOrder(fields) {
  const session = await Payment.startSession();
  try {
    return await session.withTransaction(async () => {
      const coupon = await PremiumCoupon.findOneAndUpdate({
        code: fields.coupon.code, active: true, expiresAt: { $gt: new Date() },
        $or: [{ maxOrders: null }, { $expr: { $lt: ["$orders", "$maxOrders"] } }],
      }, { $inc: { orders: 1 } }, { session, new: true });
      if (!coupon) return false;
      await Payment.create([fields], { session });
      return true;
    });
  } finally {
    await session.endSession();
  }
}
