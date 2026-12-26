import { Resend } from "resend";
import { Payment, User } from "./db.js";
import { date, money, paymentReceipt, purchaseLabel } from "./paymentReceipt.js";

function emailMode() {
  const key = process.env.RAZORPAY_KEY_ID?.trim();
  if (key?.startsWith("rzp_live_")) return "live";
  if (key?.startsWith("rzp_test_") && process.env.PAYMENT_EMAIL_TEST_MODE === "true") return "test";
}

// Called only on first verified capture, inside the entitlement transaction.
export function queueConfirmation(payment) {
  const mode = emailMode();
  const now = new Date();
  if (mode) payment.confirmation = { mode, queuedAt: now, nextAttemptAt: now, attempts: 0 };
}

const escapeHtml = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

async function sendConfirmation(payment) {
  const key = process.env.RESEND_API_KEY?.trim();
  const from = (process.env.EMAIL_FROM || process.env.RESEND_FROM)?.trim();
  if (!key || !from) throw new Error("Missing email configuration");
  const user = await User.findById(payment.userId).select("email").lean();
  if (!user?.email || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(user.email)) {
    throw new Error("Unavailable recipient");
  }

  const test = payment.confirmation.mode === "test";
  const subject = (test ? "[TEST] " : "") + "CodeSnipers payment confirmed";
  const intro = test ? "This is a simulated payment. No money was charged."
    : "Thank you for your purchase. Your payment was successful.";
  const rows = [
    ["Purchase", purchaseLabel(payment)],
    ...(payment.coupon ? [["Coupon " + payment.coupon.code,
      money(payment.coupon.discount) + " off " + money(payment.coupon.originalAmount)]] : []),
    ["Amount paid", money(payment.amount)],
    ["Paid on", date(payment.paidAt)],
    ["Original validity", payment.expiresAt ? "Until " + date(payment.expiresAt) : "Lifetime"],
    ["Order ID", payment.orderId],
    ["Razorpay payment ID", payment.paymentId],
    ["Receipt number", payment.receipt],
  ];
  const help = "Your PDF receipt is attached. You can also download it from Payment history in Premium. " +
    "For help, email support@codingsnipers.com with your order ID.";
  const text = [intro, ...rows.map(([label, value]) => label + ": " + value), help].join("\n");
  const html = '<div style="max-width:560px;font:16px/1.5 Arial,sans-serif;color:#102144">' +
    '<h2 style="color:#2944bf">' + subject + '</h2><p>' + intro + '</p><table>' +
    rows.map(([label, value]) => '<tr><th style="text-align:left;padding:6px 18px 6px 0">' +
      label + '</th><td>' + escapeHtml(value) + '</td></tr>').join("") +
    '</table><p>' + help + '</p></div>';

  // Fix the PDF timestamp so retries use identical attachment bytes.
  const pdf = await paymentReceipt(payment, payment.confirmation.queuedAt);
  const { data, error } = await new Resend(key).emails.send({
    from, to: [user.email], subject, text, html,
    attachments: [{ filename: "CodeSnipers-" + payment.orderId + ".pdf", content: pdf.toString("base64") }],
  }, { idempotencyKey: "payment-confirmation/" + payment.paymentId, signal: AbortSignal.timeout(15000) });
  if (error || !data?.id) throw new Error("Email was not accepted");
  return data.id;
}

const delays = [1, 5, 30, 120];

export async function processPaymentEmail() {
  const mode = emailMode();
  if (!mode) return false;
  const now = new Date();
  // A short lease allows another server to recover a job after a crash.
  const payment = await Payment.findOneAndUpdate({
    status: "captured", "confirmation.mode": mode, "confirmation.nextAttemptAt": { $lte: now },
  }, {
    $set: { "confirmation.nextAttemptAt": new Date(now.getTime() + 120000) },
    $inc: { "confirmation.attempts": 1 },
  }, { sort: { "confirmation.nextAttemptAt": 1 }, new: true, timestamps: false }).lean();
  if (!payment) return false;

  const { attempts, queuedAt } = payment.confirmation;
  const claim = { _id: payment._id, "confirmation.attempts": attempts };
  const finish = fields => Payment.updateOne(claim,
    { $set: fields, $unset: { "confirmation.nextAttemptAt": 1 } }, { timestamps: false });
  const expired = now - queuedAt > 12 * 3600000 || attempts > delays.length + 1;
  let resendId;
  if (!expired) {
    try {
      resendId = await sendConfirmation(payment);
    } catch {
      const minutes = delays[attempts - 1];
      if (minutes) {
        await Payment.updateOne(claim, { $set: {
          "confirmation.nextAttemptAt": new Date(Date.now() + minutes * 60000),
        } }, { timestamps: false });
        console.warn("Payment confirmation email deferred for retry.");
        return true;
      }
    }
  }
  if (resendId) {
    await finish({ "confirmation.acceptedAt": new Date(), "confirmation.resendId": resendId });
  } else {
    await finish({ "confirmation.failedAt": new Date() });
    console.error("Payment confirmation email could not be sent. Check mail configuration.");
  }
  return true;
}

export function startPaymentEmails() {
  if (!emailMode()) return;
  async function run() {
    let processed = false;
    try {
      processed = await processPaymentEmail();
    } catch {
      console.error("Could not process the payment email queue.");
    }
    setTimeout(run, processed ? 1000 : 10000).unref();
  }
  void run();
}
