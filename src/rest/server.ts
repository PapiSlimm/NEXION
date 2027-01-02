import { validateWebhookUrl } from "../lib/webhook-policy.js";
import { registerBillingRoutes, CUSTOMER_ROUTE_PREFIXES, checkCustomerKey } from "./billing.js";
import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { config, integrations, mission } from "../config.js";
import * as nexion from "../domains/nexion.js";
import { buildBusinessCase } from "../domains/orion.js";
import { assure } from "../domains/aegis.js";
import { getRepoHealth } from "../adapters/github.js";
import { getServiceSlo } from "../adapters/monitoring.js";
import { runQuery } from "../adapters/database.js";
import { convene } from "../domains/generals.js";
import {
  seedDefaultDestinations,
  listDestinations,
  addDestination,
  updateDestination,
  deleteDestination,
  getPublishLog,
  publishThroughGenerals,
} from "../domains/promotions.js";
import { runGovernanceSweep, getLatestSweep, getSweepHistory } from "../domains/governance.js";
import { scanContent } from "../lib/firewall.js";
import { rateLimit } from "../lib/ratelimit.js";
import { enforce, constitution, digest, isLoaded } from "../constitution/engine.js";
import { reviewForRelease, getDossiers, seatedCount } from "../constitution/inspectorate.js";
import { AGENT_OATH } from "../constitution/schedules.js";

// REST API surface. This is the integration boundary other apps consume:
// stable JSON endpoints for the three intelligence domains plus the live
// data adapters. Every handler validates input with zod.

const assessBody = z.object({
  system: z.string().min(1),
  description: z.string().optional(),
  present: z.array(z.string()).default([]),
  repo: z.string().optional(),
  service: z.string().optional(),
});

const businessCaseBody = z.object({
  opportunity: z.string().min(1),
  marketSize: z.number().optional(),
  strategicFit: z.number().min(1).max(5).optional(),
  confidence: z.number().min(0).max(1).optional(),
  effortMonths: z.number().positive().optional(),
  risks: z.array(z.string()).optional(),
});

const assuranceBody = z.object({
  initiative: z.string().min(1),
  checks: z.array(z.object({ id: z.string(), policy: z.string(), satisfied: z.boolean(), evidence: z.string().optional() })),
});

const queryBody = z.object({ sql: z.string().min(1), params: z.array(z.unknown()).optional() });

const actionBody = z.object({
  kind: z.enum(["promotion", "content", "decision", "transaction"]),
  title: z.string().min(1).max(200),
  content: z.string().min(1).max(5000),
  destination: z.string().min(1).max(80),
  audienceIsFreeTier: z.boolean().optional(),
  estimatedValueUsd: z.number().nonnegative().optional(),
});

const destinationBody = z.object({
  name: z.string().min(1).max(80),
  type: z.enum(["simulated", "webhook"]).optional(),
  webhookUrl: z.string().url().max(500).optional(),
});

export async function buildServer(): Promise<FastifyInstance> {
  const app = Fastify({ logger: { level: config.LOG_LEVEL }, bodyLimit: 64 * 1024, requestTimeout: 15_000 });
  await app.register(cors, { origin: false });
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("Cache-Control", "no-store");
    return payload;
  });
  // Public health endpoint; every API operation requires the operator key.
  // Keep the raw request body available for Stripe webhook signature checks.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    (req as any).rawBody = body;
    try { done(null, body === "" ? {} : JSON.parse(body as string)); }
    catch (e) { done(e as Error, undefined); }
  });

  // Three authentication lanes for /api/*:
  //   1. Public read-only signal routes (GET; the public dashboard) — PUBLIC_READ_API.
  //   2. Billing routes — each authenticates itself (webhook signature / session id / customer key).
  //   3. Customer keys (nxk_…) — product routes only, live-checked against Stripe.
  //   4. Operator key — everything.
  const PUBLIC_READ_PREFIXES = ["/api/nexion/rubric", "/api/nexion/repo/", "/api/nexion/service/"];
  app.addHook("onRequest", async (req, reply) => {
    if (!req.url.startsWith("/api/")) return;
    const path = req.url.split("?")[0];
    if (config.PUBLIC_READ_API && req.method === "GET" &&
        PUBLIC_READ_PREFIXES.some(p => path === p || path.startsWith(p))) return;
    if (path.startsWith("/api/billing/")) return; // self-authenticating
    if (!config.API_KEY) {
      if (config.NODE_ENV === "production") return reply.code(503).send({ error: "API authentication unavailable" });
      return;
    }
    const supplied = req.headers.authorization ?? "";
    if (supplied.startsWith("Bearer nxk_")) {
      if (!CUSTOMER_ROUTE_PREFIXES.some(p => path === p || path.startsWith(p))) {
        return reply.code(403).send({ error: "operator key required for this route" });
      }
      const verdict = await checkCustomerKey(supplied.slice(7));
      if (verdict === "ok") return;
      return reply.code(verdict === "inactive" ? 403 : 401)
        .send({ error: verdict === "inactive" ? "subscription inactive" : "Unauthorized" });
    }
    const expected = `Bearer ${config.API_KEY}`;
    const { timingSafeEqual } = await import("node:crypto");
    const a = Buffer.from(supplied);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
  });

  registerBillingRoutes(app);

  seedDefaultDestinations();

  const webhookPermitted = (url: string): boolean => {
    try { validateWebhookUrl(url); return true; } catch { return false; }
  };

  // The public front page. Without it anyone opening NEXION's address saw a JSON "not found" error.
  const frontPage = readFileSync(new URL("../../docs/index.html", import.meta.url), "utf8");
  app.get("/", async (_req, reply) => reply.type("text/html; charset=utf-8").send(frontPage));
  const pricingPage = readFileSync(new URL("../../docs/pricing.html", import.meta.url), "utf8");
  app.get("/pricing.html", async (_req, reply) => reply.type("text/html; charset=utf-8").send(pricingPage));

  app.get("/health", async () => ({ ok: true, service: "nexion-platform", ts: new Date().toISOString() }));
  app.get("/api/status", async () => ({ integrations, mission }));

  // ---- Security posture ----
  app.get("/api/security/posture", async () => ({
    firewall: { active: true, mode: "mitigation-shield" },
    rateLimiting: true,
    ssrfGuard: true,
    allowPrivateWebhook: config.ALLOW_PRIVATE_WEBHOOK,
    mission,
  }));

  app.post("/api/security/scan", { preHandler: rateLimit(120, 60_000) }, async (req, reply) => {
    const body = z.object({ content: z.string().min(1) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    return scanContent(body.data.content);
  });

  // ---- NEXION ----
  app.get("/api/nexion/rubric", { preHandler: rateLimit(120, 60_000) }, async () => ({ rubric: nexion.rubric() }));

  app.post("/api/nexion/assess", async (req, reply) => {
    const parsed = assessBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    const { repo, service, ...rest } = parsed.data;
    if (repo || service) return nexion.assessWithEvidence({ ...rest, repo, service });
    return nexion.assess(rest);
  });

  app.get<{ Params: { owner: string; repo: string } }>("/api/nexion/repo/:owner/:repo/health", { preHandler: rateLimit(60, 60_000) }, async (req, reply) => {
    try {
      return await getRepoHealth(`${req.params.owner}/${req.params.repo}`);
    } catch (e: any) {
      // Upstream failure must not masquerade as this API's own auth/status.
      const status = Number(e?.status);
      return reply.code(502).send({ error: "GitHub upstream error", upstreamStatus: Number.isFinite(status) ? status : null });
    }
  });

  app.get<{ Params: { service: string } }>("/api/nexion/service/:service/slo", { preHandler: rateLimit(60, 60_000) }, async (req) => {
    return getServiceSlo(req.params.service);
  });

  // ---- ORION ----
  app.post("/api/orion/business-case", async (req, reply) => {
    const parsed = businessCaseBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    return buildBusinessCase(parsed.data);
  });

  // ---- AEGIS ----
  app.post("/api/aegis/assurance", async (req, reply) => {
    const parsed = assuranceBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    return assure(parsed.data);
  });

  // ---- Data ----
  app.post("/api/data/query", async (req, reply) => {
    const parsed = queryBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    try {
      return await runQuery(parsed.data.sql, parsed.data.params ?? []);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  // ---- SUPERIOR GENERALS COUNCIL ----
  // Review any outbound action WITHOUT dispatching it (dry-run of the gate).
  app.post("/api/generals/review", { preHandler: rateLimit(60, 60_000) }, async (req, reply) => {
    const parsed = actionBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    return convene(parsed.data, mission);
  });

  // ---- PROMOTIONS / OUTBOUND RELEASE (council-gated) ----
  // The only sanctioned outbound path: convene the council, dispatch only on RELEASE.
  app.post("/api/promotions/publish", { preHandler: rateLimit(30, 60_000) }, async (req, reply) => {
    const parsed = actionBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    return publishThroughGenerals(parsed.data, mission, config.ALLOW_PRIVATE_WEBHOOK);
  });

  app.get("/api/promotions/destinations", async () => ({ destinations: listDestinations() }));
  app.get("/api/promotions/log", async () => ({ log: getPublishLog() }));

  app.post("/api/promotions/destinations", { preHandler: rateLimit(30, 60_000) }, async (req, reply) => {
    const parsed = destinationBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    if (parsed.data.type === "webhook" && !parsed.data.webhookUrl) {
      return reply.code(400).send({ error: "Webhook destinations require webhookUrl" });
    }
    if (parsed.data.webhookUrl && !webhookPermitted(parsed.data.webhookUrl)) {
      return reply.code(400).send({ error: "Webhook URL is not permitted" });
    }
    return { destination: addDestination(parsed.data) };
  });

  app.patch<{ Params: { id: string } }>("/api/promotions/destinations/:id", { preHandler: rateLimit(60, 60_000) }, async (req, reply) => {
    const patch = z.object({ enabled: z.boolean().optional(), webhookUrl: z.string().url().max(500).nullable().optional() }).safeParse(req.body);
    if (!patch.success) return reply.code(400).send({ error: patch.error.flatten() });
    if (patch.data.webhookUrl && !webhookPermitted(patch.data.webhookUrl)) {
      return reply.code(400).send({ error: "Webhook URL is not permitted" });
    }
    const updated = updateDestination(req.params.id, {
      enabled: patch.data.enabled,
      webhookUrl: patch.data.webhookUrl ?? undefined,
    });
    if (!updated) return reply.code(404).send({ error: "Destination not found." });
    return { destination: updated };
  });

  app.delete<{ Params: { id: string } }>("/api/promotions/destinations/:id", { preHandler: rateLimit(60, 60_000) }, async (req) => {
    return { success: deleteDestination(req.params.id) };
  });

  // ---- DAILY GOVERNANCE SWEEP ----
  app.get("/api/governance/daily", async () => ({ latest: await getLatestSweep(), history: await getSweepHistory() }));
  app.post("/api/governance/sweep", { preHandler: rateLimit(10, 60_000) }, async () => ({ record: await runGovernanceSweep() }));

  // ---- V12 CONSTITUTION (Instrument V12-CONST-001) ----
  app.get("/api/constitution/status", async () => {
    if (!isLoaded()) return { loaded: false };
    const c = constitution();
    return {
      loaded: true,
      instrument: c.instrument,
      version: c.version,
      digest: digest(),
      entrenchedArticles: c.entrenched_articles,
      releaseKinds: c.release_kinds,
      inspectorate: { seated: seatedCount(), ...c.inspectorate },
    };
  });

  app.get("/api/constitution/oath", async () => ({ oath: AGENT_OATH }));

  // Deterministic Gate 1 — dry-run the enforcement engine on an action.
  app.post("/api/constitution/enforce", { preHandler: rateLimit(120, 60_000) }, async (req, reply) => {
    const body = z
      .object({
        agent: z.string().min(1),
        kind: z.enum(["promotion", "content", "decision", "transaction", "spend", "ingest"]),
        content: z.string().min(1),
        rationale: z.string().optional(),
        destination: z.string().optional(),
        tenantFilterPresent: z.boolean().optional(),
        moneyComputedByModel: z.boolean().optional(),
        spend: z
          .object({ amountUsd: z.number(), comptrollerReceiptId: z.string().optional(), proposerAgent: z.string().optional(), authoriserAgent: z.string().optional() })
          .optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    return enforce(body.data);
  });

  // Article XIII — Superior Inspectorate General review (issues/refuses a certificate).
  app.post("/api/inspectorate/review", { preHandler: rateLimit(60, 60_000) }, async (req, reply) => {
    const body = z
      .object({
        agent: z.string().min(1),
        kind: z.enum(["promotion", "content", "decision", "transaction", "spend", "ingest"]),
        content: z.string().min(1),
        rationale: z.string().optional(),
        destination: z.string().optional(),
        risk: z.enum(["routine", "critical", "catastrophic", "amendment", "entrenched"]).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
    const gateOne = enforce(body.data);
    const dossier = reviewForRelease(
      { processId: `PROC-${Date.now()}`, requestedByAgent: body.data.agent, summary: body.data.content.slice(0, 80), payload: body.data.content, risk: body.data.risk ?? "routine" },
      gateOne,
    );
    return { gateOne, dossier };
  });

  app.get("/api/inspectorate/dossiers", async () => ({ dossiers: getDossiers() }));

  return app;
}
