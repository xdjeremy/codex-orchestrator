#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { callbackSchemas, leadToolSchemas, resultSchema, ticketSchema } from "../dist/domain.js";

const usage = `Rakazo live smoke CLI

Build first with npm run build. Set RAKAZO_SMOKE_MCP_URL to the exact project
endpoint and configure RAKAZO_SMOKE_LEAD_TOKEN_FILE or RAKAZO_SMOKE_LEAD_TOKEN.
Use http://orchestrator-api:8080/mcp/<project> on the private Compose network.
Outside Compose, use HTTPS or loopback for local tests. Use a disposable project.

node scripts/live-smoke.mjs [inspect] [--ticket ID]
node scripts/live-smoke.mjs plan --apply PROJECT --request-id ID --revision N --plan-file PATH
node scripts/live-smoke.mjs input --apply PROJECT --ticket ID --request-id ID --sequence N --text-file PATH
node scripts/live-smoke.mjs answer --apply PROJECT --ticket ID --request-id ID --sequence N --question-id ID --text-file PATH
node scripts/live-smoke.mjs evidence --ticket ID [--revision N] [--patch-file NEW_PATH]
node scripts/live-smoke.mjs review --apply PROJECT --ticket ID --request-id ID --revision N --sha-prefix HEX --decision approve
node scripts/live-smoke.mjs review --apply PROJECT --ticket ID --request-id ID --revision N --sha-prefix HEX --decision request_changes --text-file PATH
node scripts/live-smoke.mjs verify --ticket ID --dependent ID --thread UUID --gate blocked|open

1. Inspect your project and confirm its current plan revision. Plan takes a
   JSON array with two ticket definitions, first the prerequisite and then
   the dependent. The dependent must list the first ticket in dependsOn.
   Set the first ticket's deliverable to investigation to verify both
   sides of the approval gate without publication. Ask it to use the worker
   decision callback and wait for an operator answer before sending findings.
   A code prerequisite stays blocked until actual merge.
2. Apply your plan explicitly. Inspect the prerequisite for its thread UUID
   and pending question. Wait until its status is attention and use verify
   to check the bound thread and blocked gate.
3. Restart the worker using your deployment controls. Repeat verify with the
   same UUID. Use input for a correction or answer for the displayed
   question ID. Use the current update sequence. Verify the thread again
   once the resumed turn produces review evidence.
4. Read evidence at the current revision. To review, supply at least the
   first 12 hex characters of the reviewed SHA-256 and the exact revision.
   A request for changes resumes the ticket. Review new evidence after
   corrections. Once approved, verify the expected gate for your plan.
5. The initial hosted milestone ends with inspected review evidence. A code
   dependency also needs the publisher, merge poller, and a human merge.

Use the same --request-id and arguments when retrying the same write.
`;

class SmokeError extends Error {}
const expectedOptions = {
  inspect: ["ticket"],
  plan: ["apply", "request-id", "revision", "plan-file"],
  input: ["apply", "ticket", "request-id", "sequence", "text-file"],
  answer: ["apply", "ticket", "request-id", "sequence", "question-id", "text-file"],
  evidence: ["ticket", "revision", "patch-file"],
  review: ["apply", "ticket", "request-id", "revision", "sha-prefix", "decision", "text-file"],
  verify: ["ticket", "dependent", "thread", "gate"],
};
const writes = new Set(["plan", "input", "answer", "review"]);
const summarySchema = ticketSchema.pick({
  id: true, title: true, revision: true, status: true, priority: true,
  dependsOn: true, attentionKind: true,
}).extend({ latestSequence: z.int().nonnegative() });
const listSchema = z.object({ revision: z.int().nonnegative(), tickets: z.array(summarySchema) });
const pageSchema = resultSchema.extend({
  checks: callbackSchemas.result.shape.checks,
  offset: z.int().nonnegative(),
  nextOffset: z.int().nonnegative().nullable(),
  patchBase64: z.string(),
  patchText: z.string(),
});
const evidenceLimit = 131072;

function argsForPhase() {
  const [first, ...rest] = process.argv.slice(2);
  const phase = first && !first.startsWith("-") ? first : "inspect";
  if (!Object.hasOwn(expectedOptions, phase)) throw new SmokeError("Unknown smoke phase. Run with --help.");
  const options = Object.fromEntries(expectedOptions[phase].map(name => [name, { type: "string" }]));
  options.help = { type: "boolean", short: "h" };
  try {
    const result = parseArgs({ args: first === phase ? rest : process.argv.slice(2), options });
    return { phase, values: result.values };
  } catch {
    throw new SmokeError("Invalid smoke options. Run with --help.");
  }
}

function required(options, key) {
  if (options[key] === undefined || options[key] === "") throw new SmokeError(`Supply --${key}.`);
  return options[key];
}

function counter(options, key) {
  const value = required(options, key);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new SmokeError(`Supply a nonnegative integer for --${key}.`);
  }
  return Number(value);
}

function mcpUrl() {
  const parsed = z.url({ protocol: /^https?$/ }).safeParse(process.env.RAKAZO_SMOKE_MCP_URL);
  if (!parsed.success) throw new SmokeError("Set RAKAZO_SMOKE_MCP_URL to the exact project endpoint.");
  const url = new URL(parsed.data);
  const project = /^\/mcp\/([a-z0-9][a-z0-9-]{0,62})$/.exec(url.pathname)?.[1];
  const privateHttp = url.host === "orchestrator-api:8080" ||
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!project || url.username || url.password || url.search || url.hash) {
    throw new SmokeError("Use the exact /mcp/<project> URL without credentials, query, or fragment.");
  }
  if (url.protocol !== "https:" && !privateHttp) {
    throw new SmokeError("HTTP is available only for the private Compose service or loopback.");
  }
  return { url, project };
}

async function getToken() {
  const file = process.env.RAKAZO_SMOKE_LEAD_TOKEN_FILE;
  let token;
  try {
    token = (file ? await readFile(file, "utf8") : process.env.RAKAZO_SMOKE_LEAD_TOKEN)?.trim();
  } catch {
    throw new SmokeError("Could not read the lead token file.");
  }
  if (!token || !/^[^\s,]{24,4096}$/.test(token)) {
    throw new SmokeError("Configure the lead token using a token file or the environment.");
  }
  return token;
}

async function call(client, name, args, extra) {
  const checked = leadToolSchemas[name].safeParse(args);
  if (!checked.success) throw new SmokeError(`Arguments failed the ${name} input schema.`);
  const response = await client.callTool({
    name,
    arguments: { ...checked.data, ...extra },
  }, undefined, { timeout: 30_000 });
  if (response.isError) {
    const detail = response.content.find(part => part.type === "text")?.text;
    throw new SmokeError(detail ? `${name} failed. ${detail}` : `${name} failed.`);
  }
  const text = response.content.find(part => part.type === "text")?.text;
  if (!text) throw new SmokeError(`${name} returned no JSON result.`);
  return JSON.parse(text);
}

async function getEvidence(client, ticketId, revision) {
  const pages = [];
  const hash = createHash("sha256");
  let metadata;
  let offset = 0;
  for (;;) {
    const page = pageSchema.parse(await call(client, "get_review_evidence", {
      ticketId, revision: metadata?.revision ?? revision,
    }, { offset, limit: evidenceLimit }));
    const { patchBase64, patchText, offset: returnedOffset, nextOffset, ...result } = page;
    if (!metadata) metadata = result;
    const bytes = Buffer.from(patchBase64, "base64");
    const end = offset + bytes.length;
    if (result.sha256 !== metadata.sha256 || result.revision !== metadata.revision ||
        (revision !== undefined && result.revision !== revision) || result.bytes !== metadata.bytes ||
        returnedOffset !== offset || bytes.toString("base64") !== patchBase64 || end > metadata.bytes ||
        (nextOffset !== null && (nextOffset !== end || !bytes.length))) {
      throw new SmokeError("Evidence pages did not match the selected patch.");
    }
    hash.update(bytes);
    pages.push(bytes);
    offset = end;
    if (nextOffset === null) break;
  }
  if (offset !== metadata.bytes || hash.digest("hex") !== metadata.sha256) {
    throw new SmokeError("Retrieved patch did not match the reported size and SHA-256.");
  }
  return { metadata, patch: Buffer.concat(pages, offset) };
}

async function getTicket(client, ticketId) {
  return ticketSchema.parse(await call(client, "get_work", { ticketId }));
}

async function inspect(client, options) {
  if (options.ticket) return getTicket(client, options.ticket);
  return listSchema.parse(await call(client, "list_work", {}));
}

async function plan(client, options) {
  const tickets = JSON.parse(await readFile(required(options, "plan-file"), "utf8"));
  const args = {
    requestId: required(options, "request-id"),
    revision: counter(options, "revision"),
    tickets,
  };
  const checked = leadToolSchemas.approve_plan.safeParse(args);
  if (!checked.success || checked.data.tickets.length !== 2) {
    throw new SmokeError("Supply exactly two valid ticket definitions in the plan file.");
  }
  const [first, dependent] = checked.data.tickets;
  if (first.id === dependent.id || first.dependsOn.length ||
      dependent.dependsOn.length !== 1 || dependent.dependsOn[0] !== first.id) {
    throw new SmokeError("List the prerequisite first and the ticket that depends on it second.");
  }
  const existing = listSchema.parse(await call(client, "list_work", {}));
  if (existing.tickets.some(ticket => ticket.id !== first.id && ticket.id !== dependent.id)) {
    throw new SmokeError("This project has other tickets. Use a dedicated smoke project.");
  }
  return call(client, "approve_plan", checked.data);
}

async function input(client, options, answer) {
  const text = await readFile(required(options, "text-file"), "utf8");
  return call(client, "send_ticket_input", {
    requestId: required(options, "request-id"),
    ticketId: required(options, "ticket"),
    sequence: counter(options, "sequence"),
    text,
    ...(answer ? { questionId: required(options, "question-id") } : {}),
  });
}

async function evidence(client, options) {
  const revision = options.revision === undefined ? undefined : counter(options, "revision");
  const { metadata, patch } = await getEvidence(client, required(options, "ticket"), revision);
  if (options["patch-file"]) await writeFile(options["patch-file"], patch, { flag: "wx", mode: 0o600 });
  return metadata;
}

async function review(client, options) {
  const ticketId = required(options, "ticket");
  const revision = counter(options, "revision");
  const prefix = required(options, "sha-prefix");
  if (!/^[a-f0-9]{12,64}$/.test(prefix)) throw new SmokeError("Provide at least 12 lowercase hex characters from the reviewed SHA-256.");
  const decision = required(options, "decision");
  if (decision !== "approve" && decision !== "request_changes") {
    throw new SmokeError("Review decision must be approve or request_changes.");
  }
  const feedback = decision === "request_changes"
    ? await readFile(required(options, "text-file"), "utf8")
    : undefined;
  if (decision === "approve" && options["text-file"]) throw new SmokeError("Use --text-file with request_changes.");
  const requestId = required(options, "request-id");
  const { metadata } = await getEvidence(client, ticketId, revision);
  if (!metadata.sha256.startsWith(prefix)) throw new SmokeError("The retrieved evidence SHA-256 differs from the reviewed prefix.");
  return call(client, "record_review", { requestId, ticketId, revision, sha256: metadata.sha256, decision, feedback });
}

async function verify(client, options) {
  const firstId = required(options, "ticket");
  const dependentId = required(options, "dependent");
  const thread = z.uuid().safeParse(required(options, "thread"));
  if (!thread.success) throw new SmokeError("Use the Cloud thread UUID observed for the prerequisite.");
  const gate = required(options, "gate");
  if (gate !== "blocked" && gate !== "open") throw new SmokeError("Gate must be blocked or open.");
  const [first, dependent] = await Promise.all([getTicket(client, firstId), getTicket(client, dependentId)]);
  if (firstId === dependentId || dependent.dependsOn.length !== 1 ||
      dependent.dependsOn[0] !== first.id) {
    throw new SmokeError("The specified tickets do not form the expected prerequisite and dependent pair.");
  }
  if (first.threadId !== thread.data) throw new SmokeError("The prerequisite Cloud thread does not match the recorded UUID.");
  const satisfied = first.status === "merged" ||
    (first.deliverable === "investigation" && first.status === "approved");
  if ((gate === "open") !== satisfied) throw new SmokeError("The prerequisite is in a different gate state.");
  if (!satisfied && (dependent.status !== "queued" || dependent.threadId || dependent.results.length)) {
    throw new SmokeError("The blocked dependent is no longer queued and untouched.");
  }
  if (satisfied && (!z.uuid().safeParse(dependent.threadId).success || dependent.threadId === first.threadId)) {
    throw new SmokeError("The dependent has not yet started in its own Cloud thread.");
  }
  return {
    threadId: first.threadId,
    prerequisite: { ticketId: first.id, status: first.status, acknowledgedSequence: first.acknowledgedSequence },
    dependent: { ticketId: dependent.id, status: dependent.status, threadId: dependent.threadId },
    gate,
  };
}

const phases = { inspect, plan, input, answer: (client, options) => input(client, options, true), evidence, review, verify };
let token;
try {
  const { phase, values } = argsForPhase();
  if (values.help) {
    console.log(usage);
  } else {
    const { url, project } = mcpUrl();
    if (writes.has(phase) && values.apply !== project) {
      throw new SmokeError("Supply --apply with the exact disposable project ID to authorize this write.");
    }
    token = await getToken();
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      fetch: (input, init) => {
        if (String(input) !== url.href) throw new SmokeError("MCP request left the configured endpoint.");
        return fetch(input, { ...init, redirect: "error" });
      },
    });
    const client = new Client({ name: "rakazo-live-smoke", version: "0.1.0" });
    try {
      await client.connect(transport, { timeout: 30_000 });
      const result = await phases[phase](client, values);
      console.log(JSON.stringify(result, (_, value) =>
        typeof value === "string" ? value.replaceAll(token, "[redacted]") : value, 2));
    } finally {
      await client.close();
    }
  }
} catch (error) {
  const message = error instanceof SmokeError ? error.message
    : "Live smoke failed. Check the endpoint, credential, input files, and project state.";
  console.error(token ? message.replaceAll(token, "[redacted]") : message);
  process.exitCode = 1;
}
