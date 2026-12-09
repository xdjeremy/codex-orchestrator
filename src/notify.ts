import { createHmac } from "node:crypto";
import { z } from "zod";

export type WebhookConfig = { url: string; secret: string };

export type Notification = {
  source: string;
  eventId: string;
  title: string;
  body: string;
  url?: string;
};

const acknowledgement = z.union([
  z.object({ ok: z.literal(true), ignored: z.literal(true) }),
  z.object({
    ok: z.literal(true),
    messageId: z.string().min(1),
    runId: z.string().nullable(),
    seq: z.number().int().nonnegative(),
  }),
]);

export class RakazoWebhook {
  #url: URL;
  #secret: string;
  #fetch: typeof fetch;

  constructor(config: WebhookConfig, fetcher: typeof fetch = fetch) {
    let url: URL;
    try {
      url = new URL(config.url);
    } catch {
      throw new Error("Invalid Rakazo webhook URL");
    }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        !/^\/api\/v1\/bots\/[a-z\d_-]+\/webhook$/i.test(url.pathname)) {
      throw new Error("Invalid Rakazo webhook URL");
    }
    if (!config.secret) throw new Error("Missing Rakazo webhook signing key");
    this.#url = url;
    this.#secret = config.secret;
    this.#fetch = fetcher;
  }

  async send(notification: Notification): Promise<void> {
    if (!/^[a-z\d][a-z\d_:-]{0,255}$/i.test(notification.eventId)) {
      throw new Error("Invalid Rakazo notification event ID");
    }
    const { source, eventId, title, body, url } = notification;
    const payload = JSON.stringify({ source, eventId, title, body, url });
    if (Buffer.byteLength(payload) > 64 * 1024) {
      throw new Error("Rakazo notification exceeds the webhook body limit");
    }
    const timestamp = String(Math.floor(Date.now() / 1_000));
    const signature = createHmac("sha256", this.#secret)
      .update(`${eventId}.${timestamp}.${payload}`)
      .digest("base64");

    let response: Response;
    try {
      response = await this.#fetch(this.#url, {
        method: "POST",
        body: payload,
        headers: {
          "content-type": "application/json",
          "webhook-id": eventId,
          "webhook-timestamp": timestamp,
          "webhook-signature": `v1,${signature}`,
        },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error("Rakazo webhook request failed");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Rakazo webhook request failed (HTTP ${response.status})`);
    }

    const data: unknown = await response.json().catch(() => null);
    const result = acknowledgement.safeParse(data);
    if (!result.success) throw new Error("Invalid Rakazo webhook acknowledgement");
    if ("ignored" in result.data) throw new Error("Rakazo webhook ignored the notification");
  }
}
