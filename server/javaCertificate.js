import { randomUUID } from "node:crypto";
import { JavaCertificate, PracticeSubmission, Submission } from "./db.js";

const required = 100;

function publicAward(row) {
  return { id: row.certificateId, kind: "java-100", student: row.student,
    title: "Java 100 Problems Certificate", path: "Java", completedAt: row.completedAt };
}

export async function verifyJavaCertificate(certificateId) {
  const row = await JavaCertificate.findOne({ certificateId }).lean();
  return row && publicAward(row);
}

// A problem ID belongs to its bank. At most the first 100 distinct solves
// from either bank can affect the date of the 100th solve overall.
function firstSolves(bank, userId) {
  return bank.aggregate([
    { $match: { userId, language: "java", status: "Accepted", contestAttemptId: null,
      problemId: { $type: "objectId" }, createdAt: { $type: "date" },
      totalCount: { $gt: 0 }, $expr: { $eq: ["$passedCount", "$totalCount"] } } },
    { $group: { _id: "$problemId", first: { $min: "$createdAt" } } },
    { $sort: { first: 1 } },
    { $limit: required },
  ]);
}

export async function javaMilestone(user) {
  const userId = user._id;
  let row = await JavaCertificate.findById(userId).lean();
  if (!row) {
    const banks = await Promise.all([firstSolves(Submission, userId), firstSolves(PracticeSubmission, userId)]);
    const solves = banks.flat();
    if (solves.length < required) return { solved: solves.length, required };
    const completedAt = solves.sort((a, b) => a.first - b.first)[required - 1].first;
    try {
      row = await JavaCertificate.findOneAndUpdate({ _id: userId }, {
        $setOnInsert: { student: user.name, completedAt, certificateId: randomUUID() },
      }, { upsert: true, new: true, runValidators: true }).lean();
    } catch (error) {
      if (error.code !== 11000) throw error;
      row = await JavaCertificate.findById(userId).lean();
      if (!row) throw error;
    }
  }
  return { solved: required, required, award: publicAward(row) };
}
