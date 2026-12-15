// NEXION — minimal Stripe adapter (REST over fetch; no SDK dependency).
// Absent credentials = clearly-labelled unavailability, never fake success.
import { config } from "../config.js";
import { isTier, type Tier } from "../lib/entitlements.js";

const API = "https://api.stripe.com";

async function stripeGet(path: string): Promise<any> {
  const key = config.STRIPE_SECRET_KEY;
  if (!key) throw new Error("STRIPE_SECRET_KEY is not configured");
  const r = await fetch(`${API}${path}`, { headers: { authorization: `Bearer ${key}` } });
  const body: any = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(body?.error?.message || `stripe ${r.status}`);
    (err as any).status = r.status;
    throw err;
  }
  return body;
}

export interface CheckoutResult {
  customer: string;
  subscription: string;
  tier: Tier;
  status: string;
}

/** Resolve a completed Checkout Session into {customer, subscription, tier}. */
export async function resolveCheckoutSession(sessionId: string): Promise<CheckoutResult> {
  if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) throw Object.assign(new Error("invalid session id"), { status: 400 });
  const s = await stripeGet(`/v1/checkout/sessions/${sessionId}`);
  if (s.status !== "complete") throw Object.assign(new Error("checkout session is not complete"), { status: 409 });
  const subscription = typeof s.subscription === "string" ? s.subscription : s.subscription?.id;
  const customer = typeof s.customer === "string" ? s.customer : s.customer?.id;
  if (!subscription || !customer) throw Object.assign(new Error("session has no subscription"), { status: 409 });
  const sub = await stripeGet(`/v1/subscriptions/${subscription}`);
  const tier = tierOfSubscription(sub);
  if (!tier) throw Object.assign(new Error("subscription price is not a NEXION tier"), { status: 409 });
  return { customer, subscription, tier, status: sub.status };
}

function tierOfSubscription(sub: any): Tier | null {
  for (const item of sub?.items?.data ?? []) {
    const t = item?.price?.metadata?.tier;
    if (isTier(t)) return t;
  }
  return null;
}

export interface SubscriptionState {
  status: string;
  active: boolean;
  tier: Tier | null;
  currentPeriodEnd: number | null;
  checkedAt: number;
  source: "stripe" | "cache" | "unavailable";
}

const ACTIVE = new Set(["active", "trialing", "past_due"]); // past_due keeps access during dunning
const cache = new Map<string, SubscriptionState>();
const CACHE_TTL_MS = 5 * 60_000;

/** Live subscription state, cached 5 minutes. If Stripe is unreachable the last
 *  known state is used; with no known state, access is allowed and labelled —
 *  availability over lockout for a transient upstream failure. */
export async function subscriptionState(subscriptionId: string): Promise<SubscriptionState> {
  const hit = cache.get(subscriptionId);
  if (hit && Date.now() - hit.checkedAt < CACHE_TTL_MS) return { ...hit, source: "cache" };
  try {
    const sub = await stripeGet(`/v1/subscriptions/${subscriptionId}`);
    const state: SubscriptionState = {
      status: sub.status,
      active: ACTIVE.has(sub.status),
      tier: tierOfSubscription(sub),
      currentPeriodEnd: sub.current_period_end ?? null,
      checkedAt: Date.now(),
      source: "stripe",
    };
    cache.set(subscriptionId, state);
    return state;
  } catch (e: any) {
    // A definitive Stripe "no such subscription" is a real revocation signal.
    if (e?.status === 404) {
      const gone: SubscriptionState = { status: "canceled", active: false, tier: null, currentPeriodEnd: null, checkedAt: Date.now(), source: "stripe" };
      cache.set(subscriptionId, gone);
      return gone;
    }
    if (hit) return { ...hit, source: "cache" };
    return { status: "unknown", active: true, tier: null, currentPeriodEnd: null, checkedAt: Date.now(), source: "unavailable" };
  }
}

/** Test hook. */
export function _clearSubscriptionCache(): void {
  cache.clear();
}
