import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { RakazoWebhook } from "../src/notify.js";

const config = {
  url: "https://rakazo.example/api/v1/bots/bot-1/webhook",
  secret: "whsec_dGVzdA==",
};
const notification = {
  source: "codex-orchestrator",
  eventId: "ticket-1:awaiting-review",
  title: "Review needed",
  body: "Verify the signed delivery ✓",
  url: "https://github.com/acme/project/pull/1",
};

test("signs exact UTF-8 body bytes with a stable ID according to Rakazo's bot webhook", async () => {
  const deliveries: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.url, config.url);
    assert.equal(request.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    assert.equal(request.headers.has("authorization"), false);
    assert.equal(request.headers.get("content-type"), "application/json");
    const timestamp = request.headers.get("webhook-timestamp");
    const id = request.headers.get("webhook-id");
    assert.equal(id, notification.eventId);
    assert.ok(Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) < 5);
    const bytes = Buffer.from(await request.arrayBuffer());
    // Pinned Rakazo source treats a whsec_-prefixed key as literal bytes.
    const signature = createHmac("sha256", config.secret)
      .update(`${id}.${timestamp}.`)
      .update(bytes)
      .digest("base64");
    assert.equal(request.headers.get("webhook-signature"), `v1,${signature}`);
    assert.deepEqual(JSON.parse(bytes.toString()), notification);
    deliveries.push(id!);
    return Response.json({ ok: true, messageId: "msg-1", runId: null, seq: 1 });
  };
  const webhook = new RakazoWebhook(config, fetcher);
  await webhook.send(notification);
  await webhook.send(notification);
  assert.deepEqual(deliveries, [notification.eventId, notification.eventId]);
});

test("surfaces ignored and malformed acknowledgements", async () => {
  await assert.rejects(
    new RakazoWebhook(config, async () => Response.json({ ok: true, ignored: true })).send(notification),
    { message: "Rakazo webhook ignored the notification" },
  );
  await assert.rejects(
    new RakazoWebhook(config, async () => Response.json({ ok: true })).send(notification),
    { message: "Invalid Rakazo webhook acknowledgement" },
  );
});

test("surfaces request failure without printing provider response details", async () => {
  await assert.rejects(
    new RakazoWebhook(config, async () => new Response("secret-provider-output", { status: 503 }))
      .send(notification),
    { message: "Rakazo webhook request failed (HTTP 503)" },
  );
});
