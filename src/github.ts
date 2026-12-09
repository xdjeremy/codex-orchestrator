import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { z } from "zod";

export type GitHubConfig = {
  appId: string;
  installationId: string;
  privateKey: string;
  repository: string;
  baseBranch: string;
};

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const repositoryName = /^(?!-)[a-z\d-]+\/[a-z\d_.-]+$/i;
const validBranch = /^(?!-)[a-z\d_./-]+$/i;
const gitHubTimeout = 10_000;

export class GitHubApp {
  #appId: string;
  #installationId: string;
  #key: KeyObject;
  #repository: string;
  #baseBranch: string;
  #fetch: typeof fetch;

  constructor(config: GitHubConfig, fetcher: typeof fetch = fetch) {
    if (!/^[a-z\d]+$/i.test(config.appId) || !/^[1-9]\d*$/.test(config.installationId)) {
      throw new Error("Invalid GitHub App or installation ID");
    }
    if (!repositoryName.test(config.repository) || /\/\.{1,2}$/.test(config.repository)) {
      throw new Error("Invalid allowed GitHub repository");
    }
    if (
      !validBranch.test(config.baseBranch) ||
      config.baseBranch.includes("..") ||
      config.baseBranch.endsWith(".") ||
      config.baseBranch.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))
    ) {
      throw new Error("Invalid allowed GitHub base branch");
    }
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
    const path = `/repos/${this.#repository}`;
    const metadata = await this.#request(path, token, z.object({
      full_name: z.string(),
      default_branch: z.string(),
    }));
    if (metadata.full_name.toLowerCase() !== this.#repository.toLowerCase() ||
        metadata.default_branch !== this.#baseBranch) {
      throw new Error("GitHub default branch is outside the configured project");
    }

    const reference = `heads/${baseBranch}`;
    const ref = await this.#request(`${path}/git/ref/${reference}`, token, z.object({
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
