// NEXION — billing & fulfillment routes.
//   POST /api/billing/webhook   Stripe events (signature-verified; audit + cache bust)
//   GET  /api/billing/activate  Checkout session -> customer key (shown once to the buyer)
//   GET  /api/billing/me        Customer key -> live entitlement state
// All three authenticate themselves (signature, session id, or customer key) and
// are exempt from the operator-key gate. Unconfigured billing answers 503.
import type { FastifyInstance } from "fastify";
import { config } from "../config.js";
import { rateLimit } from "../lib/ratelimit.js";
import { issueKey, verifyKey, verifyStripeSignature, TIER_LIMITS } from "../lib/entitlements.js";
import { resolveCheckoutSession, subscriptionState, _clearSubscriptionCache } from "../adapters/stripe.js";

export function registerBillingRoutes(app: FastifyInstance): void {
  // ---- Stripe webhook -------------------------------------------------------
  app.post("/api/billing/webhook", { preHandler: rateLimit(240, 60_000) }, async (req, reply) => {
    const secret = config.STRIPE_WEBHOOK_SECRET;
    if (!secret) return reply.code(503).send({ error: "billing webhook not configured" });
    const raw = (req as any).rawBody as string | undefined;
    if (!raw || !verifyStripeSignature(raw, req.headers["stripe-signature"] as string | undefined, secret)) {
      return reply.code(400).send({ error: "invalid signature" });
    }
    const event = req.body as any;
    const type = String(event?.type ?? "unknown");
    // Subscription lifecycle events invalidate the status cache so revocation
    // takes effect immediately instead of at cache expiry.
    if (type.startsWith("customer.subscription.")) _clearSubscriptionCache();
    req.log.info({ stripeEvent: type, id: event?.id }, "stripe webhook received");
    return { received: true };
  });

  // ---- Checkout activation: session -> key ---------------------------------
  app.get<{ Querystring: { session_id?: string } }>(
    "/api/billing/activate",
    { preHandler: rateLimit(20, 60_000) },
    async (req, reply) => {
      if (!config.STRIPE_SECRET_KEY || !config.BILLING_SIGNING_SECRET) {
        return reply.code(503).send({ error: "billing not configured" });
      }
      const sessionId = (req.query.session_id ?? "").trim();
      if (!sessionId) return reply.code(400).send({ error: "session_id is required" });
      try {
        const r = await resolveCheckoutSession(sessionId);
        const key = issueKey({ customer: r.customer, subscription: r.subscription, tier: r.tier });
        return {
          key,
          tier: r.tier,
          status: r.status,
          limits: TIER_LIMITS[r.tier],
          note: "Store this key now — it is shown once and NEXION keeps no copy. Access follows your Stripe subscription automatically.",
        };
      } catch (e: any) {
        const status = Number(e?.status);
        return reply
          .code(status === 400 || status === 409 ? status : 502)
          .send({ error: String(e?.message ?? "activation failed") });
      }
    },
  );

  // ---- Entitlement introspection -------------------------------------------
  app.get("/api/billing/me", { preHandler: rateLimit(60, 60_000) }, async (req, reply) => {
    if (!config.BILLING_SIGNING_SECRET) return reply.code(503).send({ error: "billing not configured" });
    const auth = String(req.headers.authorization ?? "");
    const key = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const claims = verifyKey(key);
    if (!claims) return reply.code(401).send({ error: "invalid customer key" });
    const sub = config.STRIPE_SECRET_KEY
      ? await subscriptionState(claims.s)
      : { status: "unverified", active: true, tier: null, currentPeriodEnd: null, checkedAt: Date.now(), source: "unavailable" as const };
    const tier = sub.tier ?? claims.t;
    if (!sub.active) return reply.code(403).send({ error: "subscription inactive", status: sub.status });
    return {
      customer: claims.c,
      tier,
      limits: TIER_LIMITS[tier],
      subscription: { id: claims.s, status: sub.status, currentPeriodEnd: sub.currentPeriodEnd, source: sub.source },
    };
  });
}

/** Route prefixes a signature-valid, subscription-active customer key may call. */
export const CUSTOMER_ROUTE_PREFIXES = [
  "/api/billing/",
  "/api/status",
  "/api/nexion/",
  "/api/orion/",
  "/api/aegis/",
  "/api/security/scan",
];

/** Returns "ok" | "inactive" | "invalid" for a bearer customer key. */
export async function checkCustomerKey(bearer: string): Promise<"ok" | "inactive" | "invalid"> {
  const claims = verifyKey(bearer);
  if (!claims) return "invalid";
  if (!config.STRIPE_SECRET_KEY) return "ok"; // signature-only mode (no Stripe creds to check against)
  const sub = await subscriptionState(claims.s);
  return sub.active ? "ok" : "inactive";
}
