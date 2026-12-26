import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

export function hasReceipt(payment) {
  return ["captured", "refund_pending", "refunded"].includes(payment.status) &&
    Boolean(payment.receipt && payment.paymentId && payment.paidAt);
}

export const money = paise => "INR " + (paise / 100).toFixed(2);
export const date = value => new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata",
}).format(value) + " IST";

export function purchaseLabel(payment) {
  const modules = payment.modulesToGrant.map(m => m === "PRACTICE" ? "Practice" : m).join(" + ");
  return payment.planCode === "COMPLETE" && payment.modulesToGrant.length === 1
    ? modules + " upgrade" : modules + " Premium";
}

export async function paymentReceipt(payment, asOf = new Date()) {
  const pdf = await PDFDocument.create();
  pdf.setCreationDate(asOf);
  pdf.setModificationDate(asOf);
  pdf.setTitle("CodeSnipers payment receipt " + payment.receipt);
  const page = pdf.addPage([595, 842]);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(.06, .13, .26);
  const muted = rgb(.28, .35, .46);
  const blue = rgb(.16, .26, .75);
  const text = (value, x, y, size, font = regular, color = ink, width = 495) => {
    const fit = Math.min(size, width / font.widthOfTextAtSize(value, 1));
    page.drawText(value, { x, y, font, color, size: fit });
  };
  const row = (label, value, y) => {
    text(label, 50, y, 11, regular, muted);
    text(value, 192, y, 12, bold, ink, 350);
  };
  const days = payment.validityDays;
  const refunded = payment.status === "refunded" ? payment.amount : payment.amountRefunded || 0;
  const status = payment.status === "refund_pending" ? "Refund pending"
    : refunded === payment.amount ? "Refunded" : refunded ? "Partially refunded" : "Paid";

  text("CodeSnipers", 50, 775, 19, bold, blue);
  text(payment.confirmation?.mode === "test" ? "Test payment receipt" : "Payment receipt", 50, 722, 30, bold);
  row("Receipt number", payment.receipt, 684);
  page.drawRectangle({ x: 46, y: 560, width: 503, height: 92, color: rgb(.93, .95, 1) });
  text("Amount paid", 65, 620, 12, regular, muted);
  text(money(payment.amount), 65, 583, 24, bold, blue);
  text(status, 375, 596, 15, bold, ink, 160);
  row("Student ID", String(payment.userId), 516);
  row("Purchase", purchaseLabel(payment), 480);
  row("Original term", days == null ? "Lifetime" : days + (days === 1 ? " day" : " days"), 444);
  row("Paid on", date(payment.paidAt), 408);
  row("Order ID", payment.orderId, 372);
  row("Razorpay payment ID", payment.paymentId, 336);
  row("Amount refunded", money(refunded), 300);
  if (payment.refundedAt) row("Refunded on", date(payment.refundedAt), 264);
  if (payment.coupon) row("Coupon " + payment.coupon.code,
    money(payment.coupon.discount) + " off " + money(payment.coupon.originalAmount), 232);
  row("Net paid", money(payment.amount - refunded), 200);
  page.drawLine({ start: { x: 50, y: 180 }, end: { x: 545, y: 180 }, color: blue });
  text("Payment record as of " + date(asOf), 50, 143, 11, regular, muted);
  text("For help, email support@codingsnipers.com with your order ID.", 50, 113, 11, regular, muted);
  return Buffer.from(await pdf.save());
}
