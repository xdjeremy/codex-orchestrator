import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { test } from "node:test";
import { GitHubApp } from "../src/github.js";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const config = {
  appId: "42",
  installationId: "100",
  privateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  repository: "acme/project",
  baseBranch: "main",
};

test("authenticates as the app and reads the pinned default branch with a repository-scoped token", async () => {
  let requests = 0;
  const baseSha = "a".repeat(40);
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    requests++;
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    const authorization = request.headers.get("authorization");
    switch (requests) {
      case 1: {
        assert.equal(request.url, "https://api.github.com/app/installations/100/access_tokens");
        assert.equal(request.method, "POST");
        assert.deepEqual(await request.json(), {
          repositories: ["project"],
          permissions: { contents: "read" },
        });
        assert.match(authorization ?? "", /^Bearer /);
        const [header, claims, signature] = authorization!.slice(7).split(".");
        assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), {
          alg: "RS256",
          typ: "JWT",
        });
        const jwt = JSON.parse(Buffer.from(claims, "base64url").toString());
        const now = Math.floor(Date.now() / 1_000);
        assert.equal(jwt.iss, config.appId);
        assert.ok(jwt.iat >= now - 65 && jwt.iat < now);
        assert.ok(jwt.exp > now && jwt.exp <= now + 600);
        assert.ok(verify("RSA-SHA256", Buffer.from(`${header}.${claims}`), publicKey,
          Buffer.from(signature, "base64url")));
        return Response.json({ token: "installation-token" });
      }
      case 2:
        assert.equal(request.url, "https://api.github.com/repos/acme/project");
        assert.equal(authorization, "Bearer installation-token");
        return Response.json({ full_name: "acme/project", default_branch: "main" });
      case 3:
        assert.equal(request.url, "https://api.github.com/repos/acme/project/git/ref/heads/main");
        assert.equal(authorization, "Bearer installation-token");
        return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: baseSha } });
      default:
        assert.fail("Unexpected request");
    }
  };
  assert.equal(await new GitHubApp(config, fetcher).readBaseSha("acme/project", "main"), baseSha);
  assert.equal(requests, 3);
});

test("rejects a different repository or branch before minting a token", async () => {
  const app = new GitHubApp(config, async () => assert.fail("Unexpected request"));
  await assert.rejects(app.readBaseSha("acme/other", "main"), /outside the configured project/);
  await assert.rejects(app.readBaseSha("acme/project", "other"), /outside the configured project/);
});

test("fails closed when the provider reports a different default branch", async () => {
  const app = new GitHubApp(config, async (input) => {
    switch (String(input)) {
      case "https://api.github.com/app/installations/100/access_tokens":
        return Response.json({ token: "installation-token" });
      case "https://api.github.com/repos/acme/project":
        return Response.json({ full_name: "acme/project", default_branch: "develop" });
      default:
        assert.fail("Unexpected request");
    }
  });
  await assert.rejects(app.readBaseSha(), /default branch is outside/);
});

test("omits provider response details and network errors", async () => {
  const rejected = new GitHubApp(config, async () =>
    Response.json({ error: "secret-provider-output" }, { status: 403 }));
  await assert.rejects(rejected.readBaseSha(), { message: "GitHub request failed (HTTP 403)" });
  const disconnected = new GitHubApp(config, async () => { throw new Error("secret-provider-output"); });
  await assert.rejects(disconnected.readBaseSha(), { message: "GitHub request failed" });
});

test("onboarding discovers the branch and verifies the pinned worker kit at one exact commit", async () => {
  const commit = "b".repeat(40);
  let lock = "dd13d7a8dd3fce3f477e57ecdd2e75775c8adbd4\n";
  const paths: string[] = [];
  const app = new GitHubApp({ ...config, baseBranch: undefined }, async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === "/repos/acme/project/installation") {
      assert.match(request.headers.get("authorization") ?? "", /^Bearer [^.]+\.[^.]+\.[^.]+$/);
      return Response.json({ id: 100 });
    }
    if (request.method === "POST") {
      assert.deepEqual(await request.json(), { repositories: ["project"], permissions: { contents: "read" } });
      return Response.json({ token: "installation-token" });
    }
    assert.equal(request.headers.get("authorization"), "Bearer installation-token");
    if (url.pathname === "/repos/acme/project") return Response.json({ full_name: "Acme/Project", default_branch: "release/current" });
    if (url.pathname.endsWith("/git/ref/heads/release/current")) {
      return Response.json({ ref: "refs/heads/release/current", object: { type: "commit", sha: commit } });
    }
    assert.equal(url.searchParams.get("ref"), commit);
    const path = url.pathname.split("/contents/")[1];
    paths.push(path);
    return Response.json({ type: "file", path, encoding: "base64", content: Buffer.from(path.endsWith(".lock") ? lock : "kit").toString("base64") });
  });
  assert.equal(await app.inspectWorkerKit(), "release/current");
  assert.deepEqual(paths, [".rakazo/pstack.lock", ".rakazo/worker.py", ".rakazo/WORKFLOW.md",
    ".agents/skills/poteto-mode/SKILL.md", ".agents/skills/poteto-mode/worker.md"]);
  lock = "wrong pin";
  await assert.rejects(app.inspectWorkerKit(), /pstack lock/);
});

test("onboarding rejects a repository with the same name in another installation", async () => {
  const app = new GitHubApp({ ...config, repository: "other-org/project", baseBranch: undefined }, async input => {
    assert.equal(String(input), "https://api.github.com/repos/other-org/project/installation");
    return Response.json({ id: 101 });
  });
  await assert.rejects(app.inspectWorkerKit(), /outside the configured App installation/);
});
