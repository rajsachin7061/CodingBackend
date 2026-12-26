import argon2 from "argon2";
import { createHash, timingSafeEqual } from "node:crypto";

export const hashPassword = (password) => {
  if (typeof password !== "string" || !password.length) {
    throw new TypeError("A non-empty password is required.");
  }
  return argon2.hash(password, {
    type: argon2.argon2id,
    memoryCost: 19456,
    timeCost: 2,
    parallelism: 1,
  });
};

export const passwordUpdate = async (password) => ({
  $set: { passwordHash: await hashPassword(password) },
  $unset: { password: 1 },
});

// Both migration and sign-in must yield to a concurrent password reset.
export async function upgradeLegacyPassword(users, user) {
  const result = await users.updateOne(
    { _id: user._id, passwordHash: null, password: user.password },
    await passwordUpdate(user.password),
  );
  return result.modifiedCount === 1;
}

const digest = (text) => createHash("sha256").update(text).digest();

export async function verifyUserPassword(users, user, password) {
  if (!user || typeof password !== "string" || !password) return false;
  if (user.passwordHash != null) {
    if (!user.passwordHash.startsWith("$argon2id$")) return false;
    return argon2.verify(user.passwordHash, password);
  }
  if (typeof user.password !== "string" ||
      !timingSafeEqual(digest(user.password), digest(password))) return false;
  return upgradeLegacyPassword(users, user);
}
