// NEXION — stateless customer entitlements.
// A customer key (nxk_…) is a signed claim {customer, subscription, tier} issued
// after a verified Stripe checkout. No database: the signature proves issuance,
// and the subscription's LIVE status is checked against Stripe on use (cached).
// Revocation therefore follows Stripe automatically: cancel the subscription and
// the key stops working within the cache window.
import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";
import { config } from "../config.js";

export type Tier = "builder" | "team" | "business";

export interface TierLimits {
  label: string;
  seats: number;
  repos: number;
  apiCallsPerMonth: number;
  tecaQuestionsPerMonth: number;
}

export const TIER_LIMITS: Record<Tier, TierLimits> = {
  builder: { label: "NEXION Builder", seats: 3, repos: 5, apiCallsPerMonth: 50_000, tecaQuestionsPerMonth: 200 },
  team: { label: "NEXION Team", seats: 10, repos: 25, apiCallsPerMonth: 250_000, tecaQuestionsPerMonth: 2_000 },
  business: { label: "NEXION Business", seats: 25, repos: 100, apiCallsPerMonth: 1_000_000, tecaQuestionsPerMonth: 10_000 },
};

export function isTier(v: unknown): v is Tier {
  return v === "builder" || v === "team" || v === "business";
}

export interface KeyClaims {
  /** Stripe customer id (cus_…) */
  c: string;
  /** Stripe subscription id (sub_…) */
  s: string;
  /** tier */
  t: Tier;
  /** issued at (unix seconds) */
  i: number;
  /** nonce — distinguishes reissues */
  n: string;
}

const b64u = (b: Buffer | string): string => Buffer.from(b).toString("base64url");

function sign(payloadB64: string, secret: string): string {
  return createHmac("sha256", secret).update(payloadB64).digest("base64url");
}

/** Issue a customer key. Throws when billing is not configured. */
export function issueKey(claims: { customer: string; subscription: string; tier: Tier }): string {
  const secret = config.BILLING_SIGNING_SECRET;
  if (!secret) throw new Error("BILLING_SIGNING_SECRET is not configured");
  const payload: KeyClaims = {
    c: claims.customer,
    s: claims.subscription,
    t: claims.tier,
    i: Math.floor(Date.now() / 1000),
    n: randomBytes(6).toString("base64url"),
  };
  const p = b64u(JSON.stringify(payload));
  return `nxk_${p}.${sign(p, secret)}`;
}

/** Verify a customer key's signature. Returns its claims, or null. Does NOT check live subscription status. */
export function verifyKey(key: string): KeyClaims | null {
  const secret = config.BILLING_SIGNING_SECRET;
  if (!secret || typeof key !== "string" || !key.startsWith("nxk_")) return null;
  const body = key.slice(4);
  const dot = body.lastIndexOf(".");
  if (dot <= 0) return null;
  const payloadB64 = body.slice(0, dot);
  const sig = body.slice(dot + 1);
  const expected = sign(payloadB64, secret);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as KeyClaims;
    if (typeof claims.c !== "string" || typeof claims.s !== "string" || !isTier(claims.t)) return null;
    return claims;
  } catch {
    return null;
  }
}

/** Stripe webhook signature (Stripe-Signature: t=…,v1=…) over `${t}.${rawBody}`. */
export function verifyStripeSignature(rawBody: string, header: string | undefined, secret: string, toleranceSec = 300): boolean {
  if (!header) return false;
  const parts = new Map<string, string[]>();
  for (const kv of header.split(",")) {
    const [k, v] = kv.split("=", 2).map((s) => s?.trim());
    if (!k || !v) continue;
    if (!parts.has(k)) parts.set(k, []);
    parts.get(k)!.push(v);
  }
  const t = Number(parts.get("t")?.[0]);
  const sigs = parts.get("v1") ?? [];
  if (!Number.isFinite(t) || sigs.length === 0) return false;
  if (Math.abs(Date.now() / 1000 - t) > toleranceSec) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  const eb = Buffer.from(expected);
  return sigs.some((s) => {
    const sb = Buffer.from(s);
    return sb.length === eb.length && timingSafeEqual(sb, eb);
  });
}
