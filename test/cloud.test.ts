import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCloud } from "../src/cloud.ts";

const threadId = "89ed8df8-c6d8-4f74-8f5e-3f85c5339c15";
const prompt = "Example prompt with $, shell syntax and a private bootstrap nonce.";
const turnComplete = { type: "turn.completed", usage: {} };
const started = { type: "thread.started", thread_id: threadId };

async function fixture(source: string, execute: (file: string) => Promise<void>) {
  const folder = await mkdtemp(join(tmpdir(), "rakazo-cli-"));
  try {
    const file = join(folder, "codex-fixture");
    await writeFile(file, `#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const emit = (event) => console.log(JSON.stringify(event));
${source}
`, { mode: 0o700 });
    await execute(file);
  } finally {
    await rm(folder, { force: true, recursive: true });
  }
}

test("launch emits the thread before process exit and sends the prompt by stdin", async () => {
  await fixture(`
    assert.deepEqual(process.argv.slice(2), ["exec", "--cloud", "--env", "saved-cloud",
      "--skip-git-repo-check", "--json", "-"]);
    assert.equal(fs.readFileSync(0, "utf8"), ${JSON.stringify(prompt)});
    const line = JSON.stringify(${JSON.stringify(started)}) + "\\n";
    process.stdout.write(line.slice(0, 19));
    setTimeout(() => {
      process.stdout.write(line.slice(19));
      const interval = setInterval(() => {
        if (fs.existsSync(__filename + ".persisted")) {
          clearInterval(interval);
          emit(${JSON.stringify(turnComplete)});
        }
      }, 10);
      setTimeout(() => process.exit(4), 1000).unref();
    }, 20);
  `, async (executable) => {
    const found: string[] = [];
    const result = await runCloud({
      environment: "saved-cloud",
      prompt,
      executable,
      onThread: async (id) => {
        found.push(id);
        await writeFile(executable + ".persisted", "");
      },
    });
    assert.deepEqual(found, [threadId]);
    assert.equal(result.status, "completed");
  });
});

test("resume uses the thread UUID and tolerates oversized non-protocol output", async () => {
  await fixture(`
    assert.deepEqual(process.argv.slice(2), ["exec", "--cloud", "--json", "resume", "${threadId}", "-"]);
    assert.equal(fs.readFileSync(0, "utf8"), ${JSON.stringify(prompt)});
    console.log("X".repeat(1024 * 1024 + 1));
    emit(${JSON.stringify(started)});
    emit(${JSON.stringify(turnComplete)});
  `, async (executable) => {
    const received: string[] = [];
    const result = await runCloud({
      environment: "saved-cloud",
      prompt,
      threadId,
      executable,
      onThread: async (id) => { received.push(id); },
    });
    assert.deepEqual(received, [threadId]);
    assert.equal(result.status, "completed");
  });
});

test("only a validated matching thread can be persisted", async () => {
  await fixture(`
    emit({type: "thread.started", thread_id: "not-a-uuid"});
    emit(${JSON.stringify(turnComplete)});
  `, async (executable) => {
    const found: string[] = [];
    const result = await runCloud({
      environment: "saved-cloud",
      prompt,
      executable,
      onThread: async (id) => { found.push(id); },
    });
    assert.deepEqual(found, []);
    assert.equal(result.status, "unknown");
  });
});

test("classifies active work, authentication, explicit errors, and ambiguous exits", async () => {
  const scenarios = [
    ['console.error("Error: remote thread already has an active turn; private value"); process.exitCode = 1;', "unknown"],
    ['console.error("Error: Sign in with ChatGPT and reopen Codex to use Cloud.; private value"); process.exitCode = 1;', "auth_required"],
    ['emit({type: "turn.failed", error: {message: "private value"}}); process.exitCode = 1;', "failed"],
    ['emit({type: "error", message: "private value"});', "failed"],
    ['console.log("private value"); process.exitCode = 1;', "unknown"],
    [`emit(${JSON.stringify(turnComplete)});`, "unknown"],
  ];
  for (const [source, expected] of scenarios) {
    await fixture(source, async (executable) => {
      const result = await runCloud({
        environment: "saved-cloud",
        prompt,
        executable,
        onThread: async () => {},
      });
      assert.equal(result.status, expected);
      assert.doesNotMatch(result.detail, /private value/);
    });
  }
});

test("thread persistence failure stops the launcher without surfacing secrets", async () => {
  await fixture(`
    emit(${JSON.stringify(started)});
    setInterval(() => {}, 100);
  `, async (executable) => {
    const result = await runCloud({
      environment: "saved-cloud",
      prompt,
      executable,
      onThread: async () => { throw new Error("private value"); },
    });
    assert.equal(result.status, "unknown");
    assert.doesNotMatch(result.detail, /private value/);
  });
});
