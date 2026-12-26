import test from "node:test";
import assert from "node:assert/strict";
import { experienceSummary } from "../server/experience.js";

test("level one starts empty and XP carries over at each level boundary", () => {
  for (const [coding, quizzes, level, progress] of [
    [0, 0, 1, 0], [24, 4, 1, 248], [25, 0, 2, 0], [50, 1, 3, 2],
  ]) {
    const result = experienceSummary({ coding, practice: 0, quizzes, finals: 0 });
    assert.equal(result.level, level);
    assert.equal(result.progress, progress);
    assert.equal(result.total, (level - 1) * result.levelSize + progress);
  }
});
