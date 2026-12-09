import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { z } from "zod";

export type GitHubConfig = {
  appId: string;
  installationId: string;
  privateKey: string;
  repository: string;
  baseBranch?: string;
};

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const repositoryName = /^(?!-)[a-z\d-]+\/[a-z\d_.-]+$/i;
const validBranch = /^(?!-)[a-z\d_./-]+$/i;
const gitHubTimeout = 10_000;

function checkBranch(branch: string): void {
  if (!validBranch.test(branch) || branch.includes("..") || branch.endsWith(".") ||
      branch.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock"))) {
    throw new Error("Invalid allowed GitHub base branch");
  }
}

export class GitHubApp {
  #appId: string;
  #installationId: string;
  #key: KeyObject;
  #repository: string;
  #baseBranch?: string;
  #fetch: typeof fetch;

  constructor(config: GitHubConfig, fetcher: typeof fetch = fetch) {
    if (!/^[a-z\d]+$/i.test(config.appId) || !/^[1-9]\d*$/.test(config.installationId)) {
      throw new Error("Invalid GitHub App or installation ID");
    }
    if (!repositoryName.test(config.repository) || /\/\.{1,2}$/.test(config.repository)) {
      throw new Error("Invalid allowed GitHub repository");
    }
    if (config.baseBranch !== undefined) checkBranch(config.baseBranch);
    try {
      this.#key = createPrivateKey(config.privateKey);
    } catch {
      throw new Error("Invalid GitHub App private key");
    }
    if (this.#key.asymmetricKeyType !== "rsa") {
      throw new Error("GitHub App requires an RSA private key");
    }
    this.#appId = config.appId;
    this.#installationId = config.installationId;
    this.#repository = config.repository;
    this.#baseBranch = config.baseBranch;
    this.#fetch = fetcher;
  }

  async readBaseSha(repository = this.#repository, baseBranch = this.#baseBranch): Promise<string> {
    if (repository.toLowerCase() !== this.#repository.toLowerCase() || baseBranch !== this.#baseBranch) {
      throw new Error("GitHub repository or base branch is outside the configured project");
    }

    const token = await this.#installationToken({ contents: "read" });
    const branch = await this.#defaultBranch(token);
    if (!baseBranch || branch !== baseBranch) throw new Error("GitHub default branch is outside the configured project");
    return this.#head(token, branch);
  }

  async inspectWorkerKit(): Promise<string> {
    // Installation token requests accept repository names without owner qualification.
    const installation = await this.#request(`/repos/${this.#repository}/installation`, this.#appJwt(),
      z.object({ id: z.number().int().positive() }));
    if (String(installation.id) !== this.#installationId) {
      throw new Error("GitHub repository is outside the configured App installation");
    }
    const token = await this.#installationToken({ contents: "read" });
    const branch = await this.#defaultBranch(token);
    const commit = await this.#head(token, branch);
    const paths = [".rakazo/pstack.lock", ".rakazo/worker.py", ".rakazo/WORKFLOW.md",
      ".agents/skills/poteto-mode/SKILL.md", ".agents/skills/poteto-mode/worker.md"];
    for (const path of paths) {
      const file = await this.#request(`/repos/${this.#repository}/contents/${path}?ref=${commit}`, token,
        z.object({ path: z.literal(path), type: z.literal("file"), encoding: z.literal("base64"), content: z.string().min(1) }))
        .catch(() => { throw new Error(`Could not read ${path} at the default branch commit. Check access and install the pinned worker kit.`); });
      if (path === ".rakazo/pstack.lock" &&
          Buffer.from(file.content, "base64").toString("utf8").trim() !== "dd13d7a8dd3fce3f477e57ecdd2e75775c8adbd4") {
        throw new Error("The pstack lock does not match michael-denyer/pstack-claude v0.9.180");
      }
    }
    return branch;
  }

  async #defaultBranch(token: string): Promise<string> {
    const metadata = await this.#request(`/repos/${this.#repository}`, token, z.object({
      full_name: z.string(),
      default_branch: z.string(),
    }));
    if (metadata.full_name.toLowerCase() !== this.#repository.toLowerCase()) {
      throw new Error("GitHub repository is outside the configured project");
    }
    checkBranch(metadata.default_branch);
    return metadata.default_branch;
  }

  async #head(token: string, branch: string): Promise<string> {
    const reference = `heads/${branch}`;
    const ref = await this.#request(`/repos/${this.#repository}/git/ref/${reference}`, token, z.object({
      ref: z.literal(`refs/${reference}`),
      object: z.object({ type: z.literal("commit"), sha }),
    }));
    return ref.object.sha;
  }

  async #installationToken(permissions: Record<string, "read" | "write">): Promise<string> {
    const token = await this.#request(
      `/app/installations/${this.#installationId}/access_tokens`,
      this.#appJwt(),
      z.object({ token: z.string().regex(/^[a-z\d_.-]+$/i) }),
      { repositories: [this.#repository.split("/")[1]], permissions },
    );
    return token.token;
  }

  #appJwt(): string {
    const now = Math.floor(Date.now() / 1_000);
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({ iss: this.#appId, iat: now - 60, exp: now + 540 }))
      .toString("base64url");
    const unsigned = `${header}.${claims}`;
    return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), this.#key).toString("base64url")}`;
  }

  async #request<T>(path: string, token: string, schema: z.ZodType<T>, body?: object): Promise<T> {
    const headers = {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "rakazo-codex-orchestrator",
      "content-type": "application/json",
    };
    let response: Response;
    try {
      response = await this.#fetch(`https://api.github.com${path}`, {
        headers,
        method: body ? "POST" : "GET",
        body: body && JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(gitHubTimeout),
      });
    } catch {
      throw new Error("GitHub request failed");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`GitHub request failed (HTTP ${response.status})`);
    }
    const data: unknown = await response.json().catch(() => null);
    const result = schema.safeParse(data);
    if (!result.success) throw new Error("Invalid GitHub response");
    return result.data;
  }
}
