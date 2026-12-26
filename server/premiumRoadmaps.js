import { RoadmapProgress } from "./db.js";

// IDs are persistent milestones. Patterns associate existing tagged exercises
// with one lesson, in priority order, without duplicating multi-topic problems.
const lessons = {
  DSA: [
    {
      id: "scan", title: "Arrays and sliding windows", match: /array|window|string|prefix sum|two pointer/,
      goal: "Update a running result without rescanning the whole input.",
      lesson: "For a fixed window of three values, sum the first three once. As the window moves, subtract the value leaving and add the value entering. Each shift costs constant time, so all windows take linear time.",
      question: "In [2, 5, 1, 6], the first window sums to 8. What is the next sum?",
      choices: ["7", "12", "14"], answer: 1, hint: "The 2 leaves the window as the 6 enters.",
    },
    {
      id: "lookup", title: "Hash maps and sets", match: /hash|dictionary|frequency|set\b/,
      goal: "Choose between storing membership and storing counts.",
      lesson: "A set answers whether a value appeared. A frequency map also records how often it appeared. For two-sum, checking whether the complement is already in a set before inserting the current number keeps the two indices distinct.",
      question: "For target 10 and input [5], why check the set before inserting 5?",
      choices: ["To avoid using the same index twice", "To sort the input", "To remove negative values"], answer: 0,
      hint: "A match must come from a previously visited position.",
    },
    {
      id: "order", title: "Ordering and binary search", match: /sort|binary search|greedy|interval/,
      goal: "Maintain a search range that always contains the answer.",
      lesson: "To find the first value at least as large as a target in a sorted array, work with a half-open interval [lo, hi). When the middle value qualifies, keep its index as the new upper boundary. Otherwise skip it by moving lo to mid + 1.",
      question: "Which zero-based index is the first value at least 4 in [1, 3, 3, 6, 9]?",
      choices: ["1", "2", "3"], answer: 2, hint: "The target itself does not need to appear.",
    },
    {
      id: "traverse", title: "Stacks, trees and graphs", match: /tree|graph|\bbfs\b|\bdfs\b|heap|queue|stack|linked list|trie/,
      goal: "Pick a traversal order and prevent repeated visits.",
      lesson: "A queue processes vertices in the order they were discovered. Breadth-first search therefore visits an unweighted graph by distance from the start. Mark vertices when adding them to the queue so two neighbors cannot enqueue the same vertex twice.",
      question: "Which structure explores an unweighted graph one distance layer at a time?",
      choices: ["A last-in first-out stack", "A first-in first-out queue", "A set ordered by vertex name"], answer: 1,
      hint: "Finish exploring earlier discoveries before processing later ones.",
    },
    {
      id: "states", title: "Recursion and dynamic programming", match: /dynamic|\bdp\b|recurs|backtrack|memo|knapsack/,
      goal: "Define a reusable state, its base cases and its dependencies.",
      lesson: "For stairs climbed one or two steps at a time, every route to step n ends with a move from n − 1 or n − 2. Add the counts of those disjoint groups. Start with one way to stay at step zero and one way to reach step one.",
      question: "How many distinct sequences reach step four?",
      choices: ["5", "4", "8"], answer: 0, hint: "The counts for steps two and three are 2 and 3.",
    },
  ],
  PRACTICE: [
    {
      id: "values", title: "Input, types and expressions", match: /input|output|variable|data type|operator|arithmetic/,
      goal: "Turn raw input into values before computing a result.",
      lesson: "Input often arrives as text. Convert each numeric token before arithmetic. In Python, adding two strings joins their characters, while adding two integers produces a numeric sum. Test with multi-digit input so a wrong conversion is easy to spot.",
      question: "What does Python produce for int('12') + int('3')?",
      choices: ["'123'", "36", "15"], answer: 2, hint: "Both conversions happen before addition.",
    },
    {
      id: "control", title: "Conditions and loops", match: /loop|condition|branch|iteration|pattern/,
      goal: "Specify when a loop starts, stops and makes progress.",
      lesson: "For a collection of length n, valid zero-based indices start at 0 and end at n − 1. The condition i < n keeps the index in bounds. Check what happens when the collection is empty and when it contains just one value.",
      question: "Starting at i = 0 and incrementing by one, how many times does i < 4 allow the body to run?",
      choices: ["4", "5", "3"], answer: 0, hint: "List the allowed values of i, including zero.",
    },
    {
      id: "functions", title: "Functions and contracts", match: /method|function|parameter|return|scope|recurs/,
      goal: "Separate reusable computation from displaying a result.",
      lesson: "Write down what a function accepts, what it returns and whether it changes its inputs. A function that returns its result can be tested directly and reused in larger expressions. Keep printing in the calling code when only that code needs formatted output.",
      question: "A caller needs to multiply a computed total by two. What should the total function do?",
      choices: ["Print the total only", "Return the numeric total", "Read the input twice"], answer: 1,
      hint: "The caller needs a value it can use in another expression.",
    },
    {
      id: "collections", title: "Strings and collections", match: /string|array|list|collection|tuple|map|dictionary|set\b/,
      goal: "Transform a sequence while preserving the required order.",
      lesson: "To remove duplicates while keeping the first occurrence, scan left to right. Use a set for membership checks and append unseen values to an output list. This preserves encounter order without relying on how a set iterates.",
      question: "What is the result for [3, 1, 3, 2, 1]?",
      choices: ["[1, 2, 3]", "[3, 2, 1]", "[3, 1, 2]"], answer: 2, hint: "Keep a value when it first appears.",
    },
    {
      id: "quality", title: "Reliable programs and testing", match: /class|object|exception|error|debug|test|oop|file/,
      goal: "Test boundaries and keep invalid operations from changing state.",
      lesson: "Suppose a withdrawal must be positive and cannot exceed the account balance. Validate both conditions before changing the balance. A useful test checks both the return value and the final balance after a rejected withdrawal.",
      question: "Which pair best tests the upper boundary when the balance is 100 whole units?",
      choices: ["100 and 101", "10 and 20", "0 and 1"], answer: 0, hint: "Try the largest allowed value and its immediate neighbor.",
    },
  ],
};

export async function roadmapLessons(userId, modules) {
  const progress = await RoadmapProgress.findById(userId).lean();
  const passed = new Set(progress?.passed);
  return modules.flatMap(module => lessons[module].map(({ id, title, goal, lesson, question, choices }) =>
    ({ module, id, title, goal, lesson, question, choices, passed: passed.has(id) })));
}

export function roadmapExercise(item) {
  const stages = lessons[item.module];
  const matches = text => stages.find(stage => stage.match.test(text.toLowerCase()));
  const stage = matches(item.tags.join(" ")) || matches(item.title);
  return { ...item, lessonId: stage?.id || null };
}

export async function checkRoadmapAnswer(userId, modules, body) {
  const step = modules.flatMap(module => lessons[module]).find(item => item.id === body?.id);
  if (!step || !Number.isInteger(body.choice) || body.choice < 0 || body.choice >= step.choices.length) return null;
  if (body.choice !== step.answer) return { passed: false, hint: step.hint };
  await RoadmapProgress.updateOne({ _id: userId }, { $addToSet: { passed: step.id } }, { upsert: true });
  return { passed: true };
}
