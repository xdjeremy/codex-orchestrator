import { spawn } from "node:child_process";
import type { Readable } from "node:stream";

type CloudInput = {
  environment: string;
  threadId?: string;
  prompt: string;
  onThread: (id: string) => Promise<void>;
  signal?: AbortSignal;
  executable?: string;
};

type CloudOutcome = {
  status: "completed" | "attention" | "failed" | "unknown" | "auth_required";
  detail: string;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const authError = /sign in with chatgpt|chatgpt credential expired|cloud requires a selected account|unauthorized|authentication required|(?:http(?: status)?|status code)[: ]+401\b/i;
const activeTurn = /remote thread already has an active turn/i;
const authRequired: CloudOutcome = {
  status: "auth_required",
  detail: "Codex Cloud requires a current ChatGPT login.",
};

async function* lines(stream: Readable, limit: number): AsyncGenerator<string | undefined> {
  let pending = Buffer.alloc(0);
  let overflow = false;
  for await (const chunk of stream) {
    if (!Buffer.isBuffer(chunk)) continue;
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      if (!overflow && pending.length + end - start <= limit) {
        pending = Buffer.concat([pending, chunk.subarray(start, end)]);
      } else {
        pending = Buffer.alloc(0);
        overflow = true;
      }
      if (newline < 0) break;
      yield overflow ? undefined : pending.toString("utf8");
      pending = Buffer.alloc(0);
      overflow = false;
      start = newline + 1;
    }
  }
  if (overflow || pending.length > 0) {
    yield overflow ? undefined : pending.toString("utf8");
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value));
  }
}

function eventFrom(line: string): Record<string, unknown> | undefined {
  try {
    return record(JSON.parse(line));
  } catch {
    return undefined;
  }
}

export async function runCloud(input: CloudInput): Promise<CloudOutcome> {
  if (input.threadId !== undefined && !uuid.test(input.threadId)) {
    return { status: "failed", detail: "The saved Cloud thread ID is invalid." };
  }
  if (!input.threadId && (!input.environment.trim() || input.environment.startsWith("-"))) {
    return { status: "failed", detail: "A valid saved Cloud environment is required." };
  }
  if (input.signal?.aborted) {
    return { status: "unknown", detail: "The Cloud launcher was stopped before it ran." };
  }

  const args = input.threadId
    ? ["exec", "--cloud", "--json", "resume", input.threadId, "-"]
    : ["exec", "--cloud", "--env", input.environment, "--skip-git-repo-check", "--json", "-"];
  const child = spawn(input.executable ?? "codex", args, {
    stdio: ["pipe", "pipe", "pipe"],
    signal: input.signal,
    killSignal: "SIGKILL",
  });
  let spawnFailed = false;
  let auth = false;
  let attention = false;
  const exited = new Promise<number | null>((resolve) => {
    child.on("error", () => { spawnFailed = true; });
    child.once("close", resolve);
  });
  const diagnostics = (async () => {
    for await (const line of lines(child.stderr, 8192)) {
      if (!line) continue;
      auth ||= authError.test(line);
      attention ||= activeTurn.test(line);
    }
  })().catch(() => undefined);
  child.stdin.on("error", () => {
    // The process may exit before reading the complete prompt.
  });
  child.stdin.end(input.prompt);

  let threadId: string | undefined;
  let completed = false;
  let failed = false;
  let invalidThread = false;
  try {
    for await (const line of lines(child.stdout, 1024 * 1024)) {
      if (!line) continue;
      const event = eventFrom(line);
      if (event?.type === "thread.started") {
        const id = event.thread_id;
        if (typeof id !== "string" || !uuid.test(id) ||
            (input.threadId !== undefined && id.toLowerCase() !== input.threadId.toLowerCase()) ||
            (threadId !== undefined && id !== threadId)) {
          invalidThread = true;
          break;
        }
        if (threadId === undefined) {
          threadId = id;
          await input.onThread(id);
        }
      } else if (event?.type === "turn.completed" && threadId) {
        completed = true;
      } else if (event?.type === "turn.failed" || event?.type === "error") {
        failed = true;
        const message = event.type === "error" ? event.message : record(event.error)?.message;
        if (typeof message === "string") {
          auth ||= authError.test(message);
          attention ||= activeTurn.test(message);
        }
      }
    }
  } catch {
    child.kill("SIGKILL");
    await Promise.all([exited, diagnostics]);
    return { status: "unknown", detail: "The Cloud event stream or thread persistence failed." };
  }

  if (invalidThread) child.kill("SIGKILL");
  const [code] = await Promise.all([exited, diagnostics]);
  if (input.signal?.aborted) {
    return { status: "unknown", detail: "The Cloud launcher was stopped before confirming the turn." };
  }
  if (invalidThread) return { status: "unknown", detail: "Codex Cloud emitted an invalid thread ID." };
  if (spawnFailed) return { status: "failed", detail: "The Codex CLI could not be started." };
  if (auth) return authRequired;
  if (attention) return { status: "unknown", detail: "The Cloud thread still has an active turn. Confirm its outcome before resuming." };
  if (failed) return { status: "failed", detail: "Codex Cloud reported a turn error." };
  if (completed && code === 0) return { status: "completed", detail: "The Cloud turn completed." };
  return { status: "unknown", detail: "The Codex CLI exited without confirming the Cloud turn outcome." };
}
