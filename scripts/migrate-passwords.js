// Deploy the hash-aware backend to all instances before using --apply.
import "dotenv/config";
import mongoose from "mongoose";
import { User } from "../server/db.js";
import { upgradeLegacyPassword } from "../server/passwords.js";

const apply = process.argv.includes("--apply");
const legacy = { passwordHash: null, password: { $type: "string", $ne: "" } };
try {
  await mongoose.connect(process.env.MONGODB_URI, {
    dbName: process.env.MONGODB_DB_NAME || "online_quiz",
    autoIndex: false,
    autoCreate: false,
    serverSelectionTimeoutMS: 10000,
  });
  const total = await User.countDocuments(legacy);
  console.log("Legacy passwords eligible for migration:", total);
  if (apply) {
    let upgraded = 0;
    const cursor = User.find(legacy).select("_id password").lean().cursor({ batchSize: 50 });
    for await (const user of cursor) {
      if (await upgradeLegacyPassword(User, user)) upgraded++;
    }
    console.log("Accounts upgraded:", upgraded);
  }
  const remaining = await User.countDocuments({ password: { $exists: true } });
  console.log("Accounts with a legacy password field:", remaining);
  if (apply && remaining) process.exitCode = 1;
} catch (error) {
  console.error("Password migration failed.", error.name);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
