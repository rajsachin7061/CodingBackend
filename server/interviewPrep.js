import { InterviewProgress } from "./db.js";

// Stable IDs keep a learner's review history intact when wording or order changes.
const questions = [
  ["lookup", "Fundamentals", "When would you choose a sorted array over a hash table?",
    "A sorted array gives logarithmic lookup, compact storage and ordered range scans. A hash table usually gives faster exact lookups but uses extra space and has no natural ordering.",
    "How would frequent insertions change your answer?"],
  ["window", "Fundamentals", "Why can a sliding window fail when a target-sum problem includes negative numbers?",
    "Shrinking a window after its sum exceeds the target assumes that extending it cannot reduce the sum. With [4, -1] and target 3, dropping 4 loses the answer. Prefix sums and a lookup table avoid that assumption.",
    "What would you store to count every matching subarray?"],
  ["graph", "Fundamentals", "How would you find the fewest connections between two people?",
    "Model people as vertices and connections as edges. Breadth-first search explores one hop at a time. Mark a person visited when enqueuing them and store parents to reconstruct the path. With adjacency lists, work is O(V + E).",
    "What changes if connections have different nonnegative costs?"],
  ["transactions", "Fundamentals", "Two customers try to book the last seat. How do you prevent a double booking?",
    "Make the availability check and reservation one atomic change. A conditional update can succeed for one customer and return zero affected rows for the other. Enforce uniqueness in the database and handle retries.",
    "What if payment succeeds after the reservation expires?"],
  ["shortener", "System design", "Design a URL shortener for a service with far more reads than writes.",
    "Clarify traffic and expiry requirements. Map a unique short key to the destination, enforce uniqueness on writes and cache frequently visited keys. Discuss redirect behavior and how expired links leave the cache.",
    "How would you handle a single link receiving most of the traffic?"],
  ["judge", "System design", "Design the submission flow for an online coding judge.",
    "Return a submission ID quickly, queue work and report progress separately. Run code in isolated workers with resource limits. Keep private test data on the server and make retries safe by recording each result once.",
    "What happens if a worker stops after computing the result?"],
  ["feed", "System design", "Design a leaderboard that updates after accepted submissions.",
    "Define the score and tie breaker first. Keep accepted solves as the source of truth, update a ranked index only for new solves and use a stable ordering for pagination. Explain how to rebuild the index.",
    "How would you correct a result after a rejudge?"],
  ["sync", "System design", "How should an editor synchronize drafts across devices?",
    "Keep a server revision with each draft. A save includes the last revision seen. If the server has a newer one, preserve the local draft and offer a comparison. Debounce writes and retry interrupted saves safely.",
    "How do you distinguish a lost response from a conflicting edit?"],
  ["ownership", "Behavioral", "Tell me about a bug you took responsibility for.",
    "Describe who was affected and your role. Walk through the evidence, the fix and how you verified it. End with one change that made a repeat less likely.",
    "What did you initially misunderstand?"],
  ["conflict", "Behavioral", "Describe a technical disagreement with a teammate.",
    "Explain the common goal and give the strongest argument for each option. Describe what evidence changed the decision and how you kept the other person involved.",
    "What would your teammate say about the outcome?"],
  ["deadline", "Behavioral", "When did you reduce project scope to meet a deadline?",
    "Name the constraint and the user need. Explain which work you deferred, who agreed and how you checked that the delivered version was still useful. Use a real result if available.",
    "How did you follow up on the deferred work?"],
  ["learning", "Behavioral", "Tell me about learning an unfamiliar tool to solve a problem.",
    "Describe the knowledge gap, the smallest experiment you tried and what you learned from it. Connect that learning to a concrete project outcome.",
    "How did you share what you learned with others?"],
].map(([id, topic, prompt, guide, followUp]) => ({ id, topic, prompt, guide, followUp }));

export async function interviewQuestions(userId) {
  const progress = await InterviewProgress.findById(userId).lean();
  const reviewed = new Set(progress?.reviewed);
  return questions.map(item => ({ ...item, reviewed: reviewed.has(item.id) }));
}

export async function markInterviewQuestion(userId, body) {
  if (typeof body?.reviewed !== "boolean" || !questions.some(item => item.id === body.id)) return false;
  const operation = body.reviewed ? "$addToSet" : "$pull";
  await InterviewProgress.updateOne({ _id: userId }, { [operation]: { reviewed: body.id } },
    { upsert: body.reviewed });
  return true;
}
