import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHmac } from "node:crypto";

// Billing + auth-lane tests. Env is pinned BEFORE importing config-dependent code.
process.env.API_KEY = "test-operator-key-0123456789-0123456789";
process.env.BILLING_SIGNING_SECRET = "billing-signing-secret-0123456789abcdef";
process.env.PUBLIC_READ_API = "true";
delete process.env.STRIPE_SECRET_KEY; // signature-only mode: no live Stripe calls in tests
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_0123456789";
delete process.env.GITHUB_TOKEN; // force sample mode regardless of CI host env
delete process.env.GITHUB_API_URL;

const { issueKey, verifyKey, verifyStripeSignature, TIER_LIMITS } = await import("../src/lib/entitlements.js");
const { buildServer } = await import("../src/rest/server.js");
type App = Awaited<ReturnType<typeof buildServer>>;

describe("entitlement keys", () => {
  it("round-trips claims through issue/verify", () => {
    const key = issueKey({ customer: "cus_123", subscription: "sub_456", tier: "team" });
    expect(key.startsWith("nxk_")).toBe(true);
    const claims = verifyKey(key);
    expect(claims).not.toBeNull();
    expect(claims!.c).toBe("cus_123");
    expect(claims!.s).toBe("sub_456");
    expect(claims!.t).toBe("team");
  });

  it("rejects a tampered payload", () => {
    const key = issueKey({ customer: "cus_123", subscription: "sub_456", tier: "builder" });
    const [p, sig] = key.slice(4).split(".");
    const forged = JSON.parse(Buffer.from(p, "base64url").toString());
    forged.t = "business"; // upgrade attempt
    const forgedKey = `nxk_${Buffer.from(JSON.stringify(forged)).toString("base64url")}.${sig}`;
    expect(verifyKey(forgedKey)).toBeNull();
  });

  it("rejects garbage and wrong prefixes", () => {
    expect(verifyKey("nxk_not-a-key")).toBeNull();
    expect(verifyKey("sk_live_abc")).toBeNull();
    expect(verifyKey("")).toBeNull();
  });
});

describe("stripe webhook signature", () => {
  const secret = "whsec_test_0123456789";
  const body = JSON.stringify({ id: "evt_1", type: "customer.subscription.deleted" });
  const signed = (t: number) =>
    `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;

  it("accepts a valid, fresh signature", () => {
    const t = Math.floor(Date.now() / 1000);
    expect(verifyStripeSignature(body, signed(t), secret)).toBe(true);
  });

  it("rejects a stale timestamp", () => {
    const t = Math.floor(Date.now() / 1000) - 3600;
    expect(verifyStripeSignature(body, signed(t), secret)).toBe(false);
  });

  it("rejects a wrong secret and a missing header", () => {
    const t = Math.floor(Date.now() / 1000);
    expect(verifyStripeSignature(body, signed(t), "whsec_other")).toBe(false);
    expect(verifyStripeSignature(body, undefined, secret)).toBe(false);
  });
});

describe("auth lanes over HTTP", () => {
  let app: App;
  beforeAll(async () => { app = await buildServer(); });
  afterAll(async () => { await app.close(); });

  it("public read routes stay open without any key", async () => {
    const r = await app.inject({ method: "GET", url: "/api/nexion/rubric" });
    expect(r.statusCode).toBe(200);
  });

  it("activate answers 503 when Stripe is not configured", async () => {
    const r = await app.inject({ method: "GET", url: "/api/billing/activate?session_id=cs_test_x" });
    expect(r.statusCode).toBe(503);
  });

  it("webhook rejects an unsigned payload", async () => {
    const r = await app.inject({
      method: "POST", url: "/api/billing/webhook",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ type: "customer.subscription.deleted" }),
    });
    expect(r.statusCode).toBe(400);
  });

  it("webhook accepts a correctly signed payload", async () => {
    const body = JSON.stringify({ id: "evt_2", type: "invoice.paid" });
    const t = Math.floor(Date.now() / 1000);
    const sig = `t=${t},v1=${createHmac("sha256", "whsec_test_0123456789").update(`${t}.${body}`).digest("hex")}`;
    const r = await app.inject({
      method: "POST", url: "/api/billing/webhook",
      headers: { "content-type": "application/json", "stripe-signature": sig },
      payload: body,
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().received).toBe(true);
  });

  it("a customer key opens product routes (signature-only mode)", async () => {
    const key = issueKey({ customer: "cus_t", subscription: "sub_t", tier: "builder" });
    const r = await app.inject({
      method: "POST", url: "/api/nexion/assess",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      payload: JSON.stringify({ system: "smoke", present: ["cicd", "slos"] }),
    });
    expect(r.statusCode).toBe(200);
  });

  it("a customer key is refused on operator routes", async () => {
    const key = issueKey({ customer: "cus_t", subscription: "sub_t", tier: "business" });
    const r = await app.inject({
      method: "POST", url: "/api/governance/sweep",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      payload: "{}",
    });
    expect(r.statusCode).toBe(403);
  });

  it("billing/me reflects the key's tier and limits", async () => {
    const key = issueKey({ customer: "cus_me", subscription: "sub_me", tier: "team" });
    const r = await app.inject({ method: "GET", url: "/api/billing/me", headers: { authorization: `Bearer ${key}` } });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.tier).toBe("team");
    expect(body.limits).toEqual(TIER_LIMITS.team);
  });

  it("billing/me rejects an invalid key; operator key still works everywhere", async () => {
    const bad = await app.inject({ method: "GET", url: "/api/billing/me", headers: { authorization: "Bearer nxk_bogus.sig" } });
    expect(bad.statusCode).toBe(401);
    const op = await app.inject({
      method: "POST", url: "/api/nexion/assess",
      headers: { authorization: `Bearer ${process.env.API_KEY}`, "content-type": "application/json" },
      payload: JSON.stringify({ system: "x", present: [] }),
    });
    expect(op.statusCode).toBe(200);
  });
});
