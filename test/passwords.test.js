import assert from "node:assert/strict";
import test from "node:test";
import { User } from "../server/db.js";
import { hashPassword, passwordUpdate, verifyUserPassword } from "../server/passwords.js";

const secret = "  Test 🔑 passphrase  ";

test("new credentials use independent salted Argon2id hashes", async () => {
  const passwordHash = await hashPassword(secret);
  assert.match(passwordHash, /^\$argon2id\$/);
  assert.notEqual(passwordHash, await hashPassword(secret));
  assert.equal(await verifyUserPassword(null, { passwordHash }, secret), true);
  assert.equal(await verifyUserPassword(null, { passwordHash }, secret.trim()), false);
  assert.equal(await verifyUserPassword(null, null, secret), false);
  assert.throws(() => hashPassword(""));
  assert.throws(() => hashPassword({}));
});

test("schema hides both credential fields and rejects plaintext-only registration", () => {
  for (const key of ["password", "passwordHash"]) {
    assert.equal(User.schema.path(key).options.select, false);
  }
  const doc = new User({ name: "Test", email: "test@example.org", password: secret });
  assert.ok(doc.validateSync().errors.passwordHash);
});

test("a correct legacy login upgrades once and unsets the original password", async () => {
  const user = { _id: "test", password: secret };
  let writes = 0;
  const users = { async updateOne(filter, update) {
    writes++;
    assert.deepEqual(filter, { _id: "test", passwordHash: null, password: secret });
    assert.deepEqual(update.$unset, { password: 1 });
    Object.assign(user, update.$set);
    delete user.password;
    return { modifiedCount: 1 };
  } };
  assert.equal(await verifyUserPassword(users, user, "wrong"), false);
  assert.equal(writes, 0);
  assert.equal(await verifyUserPassword(users, user, secret), true);
  assert.equal(await verifyUserPassword(users, user, secret), true);
  assert.equal(writes, 1);
});

test("stale legacy login cannot succeed after a concurrent reset", async () => {
  const users = { updateOne: async () => ({ modifiedCount: 0 }) };
  assert.equal(await verifyUserPassword(users, { _id: "test", password: secret }, secret), false);
});

test("password replacement removes plaintext and never falls back to stale credentials", async () => {
  const update = await passwordUpdate("replacement");
  assert.deepEqual(update.$unset, { password: 1 });
  const user = { ...update.$set, password: secret };
  assert.equal(await verifyUserPassword(null, user, secret), false);
  assert.equal(await verifyUserPassword(null, user, "replacement"), true);
});
