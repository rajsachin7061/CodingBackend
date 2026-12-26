import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { requestPeer as resetPeer } from "./requestPeer.js";
export { resetPeer };
import { AuthSession, ResetState, User } from "./db.js";
import { passwordUpdate } from "./passwords.js";

const minute = 60_000;
const windowMs = 15 * minute;
const invalid = () => ({
  status: 400,
  body: { message: "Invalid or expired code. Request a new code if needed." },
});
const unavailable = () => ({
  status: 503,
  body: { message: "Password recovery is temporarily unavailable. Try again later." },
});

const mac = (secret, ...parts) => createHmac("sha256", secret)
  .update(JSON.stringify(parts)).digest("hex");

function throttled(seconds) {
  return { status: 429, body: {
    message: "Too many requests. Please wait before trying again.",
    retryAfterSeconds: Math.max(1, Math.ceil(seconds)),
  } };
}

// Newest first. A unique _id makes concurrent upserts mutually exclusive
// when the existing row no longer satisfies the rolling-window predicate.
async function reserve(id, limit, now, challenge) {
  const cutoff = new Date(now - windowMs);
  const oldest = "requests." + (limit - 1);
  const filter = { _id: id, $or: [
    { [oldest]: { $exists: false } }, { [oldest]: { $lte: cutoff } },
  ] };
  if (challenge) filter["requests.0"] = { $not: { $gt: new Date(now - minute) } };
  try {
    await ResetState.collection.updateOne(filter, {
      $set: { ...challenge, purgeAt: new Date(now + windowMs) },
      $push: { requests: { $each: [new Date(now)], $position: 0, $slice: limit } },
    }, { upsert: true });
    return null;
  } catch (error) {
    if (error.code !== 11000) throw error;
    const state = await ResetState.collection.findOne({ _id: id });
    const times = state?.requests || [];
    const due = Math.max(
      times.length >= limit ? +times[limit - 1] + windowMs : 0,
      challenge && times.length ? +times[0] + minute : 0,
    );
    return throttled((due - now) / 1000);
  }
}

const lookup = email => User.findOne({ email }).select("_id passwordHash").lean();
const codeDigest = (secret, account, nonce, user, otp) =>
  mac(secret, "code", account, nonce, user?._id?.toString(), user?.passwordHash, otp);

async function issue(secret, account, email, sendEmail) {
  const user = await lookup(email);
  const now = Date.now();
  const otp = String(randomInt(100000, 1000000));
  const nonce = randomBytes(16).toString("hex");
  const blocked = await reserve(account, 3, now, {
    nonce, digest: codeDigest(secret, account, nonce, user, otp),
    remaining: 5, validUntil: new Date(now + 10 * minute),
  });
  if (blocked) return blocked;

  // Do not expose account existence through delivery latency or provider errors.
  if (user) {
    setImmediate(async () => {
      try {
        await sendEmail(email, otp);
      } catch {
        console.error("Password reset email delivery failed.");
        try {
          await ResetState.collection.updateOne({ _id: account, nonce },
            { $unset: { digest: 1, nonce: 1, validUntil: 1, remaining: 1 } });
        } catch {
          console.error("Password reset delivery cleanup failed.");
        }
      }
    });
  }
  return { status: 200, body: {
    message: "If this email is registered, a six-digit code will arrive shortly.",
    retryAfterSeconds: 60,
  } };
}

async function verify(secret, account, email, otp, password) {
  // Reserve a guess before comparing, including when several instances race.
  const state = await ResetState.collection.findOneAndUpdate({
    _id: account, remaining: { $gt: 0 }, validUntil: { $gt: new Date() },
  }, { $inc: { remaining: -1 } }, { returnDocument: "after", includeResultMetadata: false });
  if (!state) return invalid();
  const user = await lookup(email);
  const expected = codeDigest(secret, account, state.nonce, user, otp);
  if (!user || !timingSafeEqual(Buffer.from(expected), Buffer.from(state.digest))) return invalid();

  const update = await passwordUpdate(password);
  const session = await User.startSession();
  try {
    const changed = await session.withTransaction(async () => {
      const claim = await ResetState.collection.updateOne({
        _id: account, nonce: state.nonce, validUntil: { $gt: new Date() },
      }, { $unset: { digest: 1, nonce: 1, validUntil: 1, remaining: 1 } }, { session });
      if (!claim.modifiedCount) return false;
      const saved = await User.updateOne({
        _id: user._id, email, passwordHash: user.passwordHash,
      }, update, { session });
      if (!saved.modifiedCount) return false;
      await AuthSession.deleteMany({ userId: user._id, role: "user" }, { session });
      return true;
    });
    return changed
      ? { status: 200, body: { message: "Password updated successfully." } }
      : invalid();
  } finally {
    await session.endSession();
  }
}

export async function handlePasswordReset(request, path, body, sendEmail) {
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { status: 400, body: { message: "Enter a valid email address." } };
  }
  const secret = process.env.RESET_OTP_SECRET?.trim();
  if (!secret || secret.length < 32) return unavailable();
  const sending = path === "/api/auth/send-otp" || path === "/api/auth/request-password-reset";
  const otp = typeof body.otp === "string" ? body.otp.trim() : "";
  if (!sending && (!/^\d{6}$/.test(otp) || typeof body.password !== "string" || !body.password)) {
    return { status: 400, body: { message: "Enter a six-digit code and a new password." } };
  }
  try {
    const peer = mac(secret, sending ? "send" : "verify", resetPeer(request));
    const limited = await reserve(peer, sending ? 20 : 60, Date.now());
    if (limited) return limited;
    const account = mac(secret, "account", email);
    return sending ? await issue(secret, account, email, sendEmail)
      : await verify(secret, account, email, otp, body.password);
  } catch {
    console.error("Password recovery failed. Check MongoDB connectivity and transaction support.");
    return unavailable();
  }
}
