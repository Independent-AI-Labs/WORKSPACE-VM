import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { formatGoals, loadGoalChain, MAX_GOAL_BYTES } from "../src/goals.ts";

function mirror(root: string, target: string): string {
  return join(root, relative("/", target));
}

async function withRoots(run: (goalsRoot: string, work: string) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), "moderator-goals-"));
  try {
    await run(join(base, "goals"), join(base, "work"));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

async function writeGoal(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

test("goal chain walks ancestors broad to specific with session and file goals", async () => {
  await withRoots(async (root, work) => {
    const directory = join(work, "a", "b");
    const file = join(directory, "file.ts");
    await mkdir(directory, { recursive: true });
    await writeFile(file, "x");
    await writeGoal(join(mirror(root, directory), "GOALS.md"), "dir goal");
    await writeGoal(join(mirror(root, directory), "ses_s1_GOALS.md"), "session goal");
    await writeGoal(join(mirror(root, work), "GOALS.md"), "work goal");
    await writeGoal(join(mirror(root, file), "GOALS.md"), "file goal");
    const goals = await loadGoalChain(root, "ses_s1", file);
    assert.deepEqual(goals.map((goal) => goal.content), ["work goal", "dir goal", "session goal", "file goal"]);
    assert.equal(formatGoals(goals).startsWith("Goals:\n"), true);
  });
});

test("missing goal root and sparse paths are skipped", async () => {
  await withRoots(async (root, work) => {
    assert.deepEqual(await loadGoalChain(root, "ses_s1", work), []);
    await mkdir(join(mirror(root, work), "a"), { recursive: true });
    assert.deepEqual(await loadGoalChain(root, "ses_s1", join(work, "a", "missing")), []);
  });
});

test("oversized goal file is rejected", async () => {
  await withRoots(async (root, work) => {
    await writeGoal(join(mirror(root, work), "GOALS.md"), "x".repeat(MAX_GOAL_BYTES + 1));
    await assert.rejects(() => loadGoalChain(root, "ses_s1", work), /exceeds 16384 bytes/);
  });
});

test("goal symlink escaping the protected root is rejected", async () => {
  await withRoots(async (root, work) => {
    const base = await mkdtemp(join(tmpdir(), "moderator-goals-outside-"));
    try {
      const outside = join(base, "outside.md");
      await writeFile(outside, "outside", "utf8");
      const goalPath = join(mirror(root, work), "GOALS.md");
      await mkdir(dirname(goalPath), { recursive: true });
      await symlink(outside, goalPath);
      await assert.rejects(() => loadGoalChain(root, "ses_s1", work), /escapes the goals root/);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

test("invalid session id is rejected for goal lookup", async () => {
  await withRoots(async (root, work) => {
    await assert.rejects(() => loadGoalChain(root, "../escape", work), /session id is invalid/);
  });
});
