// Read-only inventory. Never infer or assign ownership from legacy claims.
import "dotenv/config";
import mongoose from "mongoose";
import { mkdir, writeFile } from "node:fs/promises";
import { Submission, User } from "../server/db.js";

const client = new mongoose.mongo.MongoClient(process.env.MONGODB_URI, {
  serverSelectionTimeoutMS: 10000,
});
const id = value => value?.toHexString?.() || "unknown";
const date = value => value instanceof Date ? value.toISOString() : "unknown";

try {
  const db = client.db(process.env.MONGODB_DB_NAME || "online_quiz");
  const records = await db.collection(Submission.collection.name).aggregate([
    { $match: { userId: null } },
    { $sort: { createdAt: 1, _id: 1 } },
    { $project: { problemId: 1, userEmail: 1, createdAt: 1 } },
    { $lookup: {
      from: User.collection.name, localField: "userEmail", foreignField: "email",
      pipeline: [{ $project: { createdAt: 1 } }], as: "owners",
    } },
    { $project: { userEmail: 0 } },
  ]).toArray();

  const snapshot = new Date().toISOString();
  let candidates = 0;
  const rows = records.map(row => {
    const owner = row.owners.length === 1 ? row.owners[0] : null;
    const plausible = owner?.createdAt instanceof Date && row.createdAt instanceof Date &&
      owner.createdAt <= row.createdAt;
    if (plausible) candidates++;
    const note = plausible ? "Check evidence" : owner ? "Check dates" : "No unique match";
    return "| " + [id(row._id), date(row.createdAt), id(row.problemId),
      id(owner?._id), date(owner?.createdAt), note, "Pending"].join(" | ") + " |";
  });

  const report = [
    "# Legacy submission ownership review",
    "",
    "Private administrative report generated " + snapshot + ". All timestamps are UTC.",
    "",
    records.length + " unlinked submissions. " + candidates +
      " have a unique email match with an account created by the submission date.",
    "No ownership has been verified. All records remain unchanged and excluded from student history and credit calculations.",
    "",
    "## Review procedure",
    "",
    "1. Check each candidate against independent evidence, such as a dated authenticated activity record. The old client supplied the email and username, so neither proves ownership.",
    "2. In a separate private review log, record the submission ID, confirmed account ID, supporting evidence, reviewer and decision date. Leave unresolved submissions unlinked.",
    "3. Before any future migration, obtain approval for the reviewed IDs, create an encrypted database backup and verify its restore in an isolated environment. Record the backup reference and timestamp. Stop if the backup or restore check fails.",
    "4. Only approved pairs may be linked. Recheck that each submission is still unlinked and verify the changes afterward. This report performs no migration.",
    "",
    "## Records",
    "",
    "| Submission ID | Submitted | Problem ID | Candidate account ID | Account created | Review | Decision |",
    "|---|---|---|---|---|---|---|",
    ...rows,
    "",
  ].join("\n");
  await mkdir("private-reports", { recursive: true, mode: 0o700 });
  const path = "private-reports/ownership-" + snapshot.replace(/[:.]/g, "-") + ".md";
  await writeFile(path, report, { flag: "wx", mode: 0o600 });
  console.log({ path, unlinked: records.length, candidates });
} catch (error) {
  console.error("Report failed.", error.name);
  process.exitCode = 1;
} finally {
  await client.close();
}
