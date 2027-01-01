/**
 * Every HTTP endpoint of the gateway as a plain function. The Next.js route files wrap these with
 * rate limiting (lib/api/next.ts); the in-browser gateway (lib/local/router.ts) calls them directly.
 * Nothing in here knows whether it runs on a server or in a browser tab.
 */
import { asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "../db";
import { auditLog, blocks, journalEntries, journalPostings, roots, spends } from "../db/schema";
import { visibleTo, type TenantScope } from "../db/tenant-context";
import { act, attachDemoAgents, BANK_ACTIONS, bankAct, createDemoAgents, DEMO_ACTIONS, demoHello, ensureCounterparty, hasDemoAgents, isBankDemoAgent, isDemoAgent, runTool, TOOL_AGENTS } from "../demo/agents";
import * as E from "../envelope/core";
import * as B from "../gateway/bank";
import * as K from "../gateway/books";
import * as A from "../gateway/auditor";
import { proof } from "../gateway/proof";
import * as G from "../gateway/service";
import * as S from "../gateway/settlement";
import * as M from "../identity/members";
import * as O from "../identity/organization-audit";
import { verifyChain } from "../ledger/chain";
import { rail, railMode } from "../rails";
import { REASON_TEXT } from "../reasons";
import { demoEnabled, policyFor } from "./route-policy";
import * as CC from "../concordium/api";
import * as X from "../execution/engine";
import * as CV from "../conversion";
import { concordiumTransactionIdentity, conversionTransactionIdentity, publicTransactionIdentity } from "../accounting/transaction";
import * as ACC from "../accounting/bridge";
import { listAssets } from "../assets";

/** Demo and simulation routes are development tools; production refuses them, whatever the UI links to. */
const DEMO_OFF: Output = { status: 404, body: { error: "This demo endpoint is not available in production." } };
/** Conversions are organization-scoped. The in-browser gateway has no session, so it refuses them instead of crashing. */
const NO_SESSION: Output = { status: 401, body: { error: "Sign in to use conversions." } };

/** True when the request carries the deployment operator's bearer secret. Used only for deployment-scoped reports. */
function operatorRequest(headers?: Record<string, string>): boolean {
  const secret = process.env.ENVELOPE_OPERATOR_SECRET;
  if (!secret) return false;
  const got = headers?.authorization ?? "";
  return got === `Bearer ${secret}`;
}

export type Input = {
  params: Record<string, string>; body: unknown;
  /** Lower-cased request headers and the body as sent; only the webhook and sweep endpoints read them. */
  headers?: Record<string, string>; raw?: string;
  /**
   * The organization the request is served for, resolved from a server-validated session by lib/api/next.ts.
   * Absent on the in-browser gateway and for signed-agent callers, which have no session and keep their old
   * reads; present, it decides what the addressed reads may return.
   */
  scope?: TenantScope | null;
};
export type Output = { status?: number; body: unknown };
export type Handler = (i: Input) => Promise<Output>;

const KEY = /^[A-Za-z0-9_-]{43}$/;
const signedIntent = z.object({ request: z.any(), sig: z.string(), chain: z.array(z.any()).min(1).max(8) });
const withMeaning = (reasons: E.Violation[]) => reasons.map((x) => ({ ...x, meaning: REASON_TEXT[x.code] }));
const spendOut = (r: G.SpendResult) => ({
  status: r.status, duplicate: r.duplicate, spendId: r.spend?.id ?? null, reasons: withMeaning(r.reasons),
  paypal: r.spend ? { captureId: r.spend.captureId, payoutBatchId: r.spend.payoutBatchId, payoutItemId: r.spend.payoutItemId, payoutStatus: r.spend.payoutStatus } : null,
  receipt: r.receipt,
});
/**
 * DEMO agents' keys are kept by this server, so whoever may press their buttons can spend their envelope.
 * That is the envelope's owner and nobody else: the request carries the owner's signature.
 */
async function ownerOfRootAsks(owner: unknown, rootId: string): Promise<boolean> {
  const p = z.object({ request: z.any(), sig: z.string(), by: z.string() }).safeParse(owner);
  if (!p.success) return false;
  const root = await getDb().query.roots.findFirst({ where: eq(roots.id, rootId) });
  return Boolean(root) && p.data.by === root!.principal && (await E.verifyReadSignature(p.data as never, "demo", rootId));
}
const NOT_OWNER = { status: 401, body: { error: "The built-in agents act only for the owner who sealed this envelope. Open it in the browser that sealed it." } };
/** Knowing an owner's public key is not being the owner: reads of an owner's books need the owner's signature. */
async function ownerAsks(body: unknown, principal: string): Promise<boolean> {
  const p = z.object({ signed: z.object({ request: z.any(), sig: z.string(), by: z.string() }) }).safeParse(body);
  return p.success && p.data.signed.by === principal && (await E.verifyReadSignature(p.data.signed as never, "treasury", principal));
}
const spendStatus = (s: string) => (s === "DENIED" ? 403 : s === "FAILED" ? 502 : s === "LAPSED" ? 409 : 200);
/** A spend the caller's organization may see. A row in another organization is "not found". */
async function spendVisible(id: string, scope: TenantScope | null | undefined): Promise<boolean> {
  const s = await getDb().query.spends.findFirst({ where: eq(spends.id, id), columns: { orgId: true } });
  return Boolean(s) && visibleTo(scope, s!.orgId);
}

/**
 * An event reported by whichever rail is configured. The rail parses its own event shape and asks its
 * provider to confirm the signature; the event is then applied once, as a reason to read a record by id.
 * Both routes below are this function: `/api/rails/webhook` is the neutral name, the PayPal path is kept
 * because PayPal's dashboard already points at it.
 */
async function railEvent(i: Input): Promise<Output> {
  const r = rail();
  // The bytes that were signed are the bytes that are applied. The body never comes from a second source,
  // so a request whose parsed body and raw text disagree cannot get an authenticated event applied with
  // different content than the provider signed.
  let parsed: unknown = i.body;
  if (typeof i.raw === "string" && i.raw.length > 0) {
    try { parsed = JSON.parse(i.raw); } catch { return { status: 400, body: { error: "The request body is not JSON." } }; }
  }
  const ev = r.events.parse(parsed);
  if (!ev) return { status: 400, body: { error: `Not a ${r.label} event.` } };
  const genuine = await S.genuineEvent(i.headers ?? {}, i.raw ?? JSON.stringify(parsed));
  if (genuine === "unconfigured") return { status: 503, body: { error: "No webhook id is configured (ENVELOPE_WEBHOOK_ID, or PAYPAL_WEBHOOK_ID on existing deployments), so events cannot be verified and are not accepted." } };
  if (genuine === "no") return { status: 401, body: { error: `${r.label} did not confirm this event.` } };
  return { body: await S.applyPayPalEvent({ id: ev.id, event_type: ev.type, resource: ev.resource }, "webhook") };
}

async function sweepFor(headers: Record<string, string> | undefined): Promise<Output> {
  const secret = process.env.CRON_SECRET;
  // A scheduler route is never anonymous in production. Without a secret there is nothing to authenticate a
  // caller with, so the route refuses instead of running work for whoever asks.
  if (!secret) {
    if (process.env.NODE_ENV === "production") {
      return { status: 503, body: { error: "CRON_SECRET is not configured, so this scheduler route cannot be authenticated and will not run." } };
    }
    return { body: await S.sweepUnfinished() };
  }
  if (headers?.authorization !== `Bearer ${secret}`) return { status: 401, body: { error: "Not authorized." } };
  return { body: await S.sweepUnfinished() };
}

/** When each unfinished payment was last put to PayPal because somebody looked at its envelope. */
const lastAsked = new Map<string, number>();

export const handlers: Record<string, Handler> = {
  /** The envelopes one owner has sealed. Shown to that owner only: the request is signed with the owner's key. */
  "POST /api/envelopes/mine": async ({ body }) => {
    const p = z.object({ signed: z.object({ request: z.any(), sig: z.string(), by: z.string().regex(KEY) }) }).safeParse(body);
    if (!p.success || !(await E.verifyReadSignature(p.data.signed as never, "treasury", p.data.signed.by))) return { status: 401, body: { error: "Sign the request with the owner's key." } };
    return { body: { roots: await getDb().select().from(roots).where(eq(roots.principal, p.data.signed.by)).orderBy(desc(roots.createdAt)).limit(30) } };
  },

  /** Seal: register a root envelope signed by the principal; the gateway places the PayPal hold. */
  /** Start a seal that the payer approves in PayPal's own checkout: returns the link to send them to. Nothing is held or recorded yet. */
  "POST /api/envelopes/approval": async ({ body }) => {
    const back = z.string().min(8).max(400).refine((u) => { try { return ["https:", "http:"].includes(new URL(u).protocol); } catch { return false; } }, "Give an absolute http(s) address to return to.");
    const b = z.object({ chain: z.array(z.any()).length(1), title: z.string().max(120).default("Envelope"), returnUrl: back, cancelUrl: back }).parse(body);
    return { body: await G.askApproval(b) };
  },
  /** The simulated payer approves in the simulated checkout. Exists only on the simulator. */
  "POST /api/sim/paypal/approve": async ({ body }) => {
    if (!demoEnabled()) return DEMO_OFF;
    if (railMode() !== "simulated") return { status: 404, body: { error: "There is no simulated checkout here: this gateway talks to a real rail." } };
    const b = z.object({ orderId: z.string().regex(/^[A-Z0-9]{6,40}$/) }).parse(body);
    const { simApproveOrder } = await import("../paypal/emulator");
    return (await simApproveOrder(b.orderId)) ? { body: { approved: true } } : { status: 409, body: { error: "There is no order with that id waiting for approval." } };
  },

  "POST /api/envelopes": async ({ body, scope }) => {
    const b = z.object({ chain: z.array(z.any()).length(1), principalName: z.string().max(80).default("Principal"), title: z.string().max(120).default("Envelope"), draftId: z.string().regex(/^draft_[A-Za-z0-9_-]{8,40}$/).optional(), paypalOrderId: z.string().regex(/^[A-Z0-9]{6,40}$/).optional() }).parse(body);
    // A signed-in person seals under the organization they are signed in to. The signature still proves the key;
    // the session only says whose money the envelope is recorded as.
    const root = await G.registerRoot({ chain: b.chain, principalName: b.principalName, title: b.title, paypalOrderId: b.paypalOrderId, orgId: scope?.orgId ?? null });
    return { body: { root, demoAgents: b.draftId ? await attachDemoAgents(b.draftId, b.chain) : false } };
  },

  "GET /api/envelopes/:id": async ({ params, scope }) => {
    const id = params.id!;
    let t = await G.tree(id, scope);
    if (!t) return { status: 404, body: { error: "No such envelope." } };
    // Anything unfinished is moved along when the page is looked at: a payout PayPal has not delivered yet or is
    // holding unclaimed, a capture it was still reviewing, a refund it refused earlier, a payment interrupted mid-way.
    // A page that stays open asks every few seconds. PayPal is asked at most that often for a payment in flight, and at most
    // twice a minute for one that is only waiting to be claimed or refunded; the sweep and PayPal's events cover the rest.
    const now = Date.now();
    const pending = t.spends.filter((s) => ["PAYOUT_PENDING", "UNCLAIMED", "CAPTURED", "RESERVED", "REFUND_DUE"].includes(s.status)).slice(-4)
      .filter((s) => now - (lastAsked.get(s.id) ?? 0) >= (s.status === "UNCLAIMED" || s.status === "REFUND_DUE" ? 30_000 : 2_500));
    for (const s of pending) lastAsked.set(s.id, now);
    if (lastAsked.size > 5000) lastAsked.clear();
    if (pending.length) { await Promise.all(pending.map((s) => G.syncSpend(s.id).catch(() => null))); t = (await G.tree(id))!; }
    const trail = await getDb().select().from(auditLog).where(eq(auditLog.subjectId, id)).orderBy(asc(auditLog.seq));
    const audit = verifyChain(t.root.principal, id, trail.map((x) => ({ ...x, createdAt: x.createdAt.toISOString() })) as never);
    return { body: {
      mode: railMode(), root: t.root, demoAgents: await hasDemoAgents(id), payees: t.payees,
      blocks: t.blocks.map(({ raw: _raw, ...b }) => b),
      spends: t.spends.map(({ signed: _s, receipt: _r, payoutTo: _p, ...s }) => ({ ...s, hasReceipt: Boolean(_r), releaseBy: (_s.request as E.PromiseRequest).releaseBy ?? null })),
      audit: { ok: audit.ok, length: audit.length, entries: trail.map((x) => ({ seq: x.seq, at: x.createdAt, actor: x.actor, action: x.action, ref: x.ref, outcome: x.outcome })) },
    } };
  },

  /** A receipt, its full authority chain, and a live check of it against PayPal. */
  "GET /api/spends/:id": async ({ params, scope }) => {
    const r = await G.reconcile(params.id!, scope);
    return { body: { ok: r.ok, checks: r.checks, receipt: r.receipt, chain: r.spend.signed.chain, spend: { id: r.spend.id, status: r.spend.status, payoutStatus: r.spend.payoutStatus, payoutTransactionId: r.spend.payoutTransactionId, agentNote: r.spend.agentNote } } };
  },

  /** The proof graph of an envelope: every signed record behind it, with what a browser needs to check each one. */
  /** Where one payment stands now, whatever its state (a receipt exists only once PayPal has captured). Asking makes the gateway ask PayPal. */
  "GET /api/spends/:id/status": async ({ params, scope }) => {
    // The check comes first: asking the provider about another organization's payment would leak that it exists.
    if (!(await spendVisible(params.id!, scope))) return { status: 404, body: { error: "No such payment." } };
    const s = await G.syncSpend(params.id!);
    return { body: { id: s.id, status: s.status, delivered: s.status === "PAID", amountMinor: s.amountMinor, currency: s.currency, payee: s.payee, purpose: s.purpose, payoutStatus: s.payoutStatus, captureId: s.captureId, refundId: s.refundId, hasReceipt: Boolean(s.receipt), reasons: withMeaning(s.reasons) } };
  },

  /** What the gateway would send PayPal if the payer disputed this payment: the signed chain of authority, in words and in full. */
  "GET /api/spends/:id/evidence": async ({ params, scope }) => ({ body: await K.evidence(params.id!, scope) }),

  /** Every call the gateway made to PayPal for this envelope, and the events PayPal reported about it. */
  "GET /api/envelopes/:id/paypal": async ({ params, scope }) => {
    const t = await S.paypalTrail(params.id!, scope);
    return t ? { body: t } : { status: 404, body: { error: "No such envelope." } };
  },

  /** The owner takes back a payout nobody claimed: PayPal cancels it and the capture is refunded. */
  "POST /api/spends/:id/recall": async ({ params, body }) => {
    const b = z.object({ signed: z.object({ request: z.any(), sig: z.string(), by: z.string().regex(KEY) }) }).parse(body);
    const s = await S.recall(params.id!, b.signed as never);
    return { status: s.status === "FAILED" && s.refundId ? 200 : 202, body: { status: s.status, spendId: s.id, refundId: s.refundId, payoutStatus: s.payoutStatus, reasons: withMeaning(s.reasons) } };
  },

  /** The configured rail reports something. Verified with that provider, applied once, and only ever as a reason to ask it by id. */
  "POST /api/rails/webhook": railEvent,
  /** The same endpoint under the name PayPal's dashboard already uses. */
  "POST /api/paypal/webhook": railEvent,

  /** Move along everything unfinished. For a scheduler: with CRON_SECRET set, it must be presented as a bearer token. */
  "POST /api/sweep": async ({ headers }) => sweepFor(headers),
  /** The same, for schedulers that can only GET (Vercel Cron). */
  "GET /api/sweep": async ({ headers }) => sweepFor(headers),

  "GET /api/proof/:root": async ({ params, scope }) => {
    const g = await proof(params.root!, undefined, { scope });
    return g ? { body: g } : { status: 404, body: { error: "No such envelope." } };
  },
  /** One payment's path back to the owner, and nothing else about the envelope. This is what a payee can be shown. */
  "GET /api/proof/:root/:spend": async ({ params, scope }) => {
    const g = await proof(params.root!, params.spend!, { scope });
    return g ? { body: g } : { status: 404, body: { error: "No such payment in that envelope." } };
  },
  /** Signed-only conversion evidence: the gateway's signed receipt, its verification result and the public transaction identity. No organization records or accounting ids are exposed. */
  "GET /api/proof/conversion/:id": async ({ params }) => {
    const conversion = await CV.conversionByIdPublic(params.id!);
    if (!conversion) return { status: 404, body: { error: "No such conversion." } };
    const receiptValid = conversion.receipt ? await CV.verifyConversionReceipt(conversion.receipt) : null;
    const tx = conversionTransactionIdentity(conversion);
    return { body: { scope: "public", conversion: { id: conversion.id, state: conversion.state, provider: conversion.provider, providerRef: conversion.providerRef, fromAssetId: conversion.fromAssetId, toAssetId: conversion.toAssetId, createdAt: conversion.createdAt, expiresAt: conversion.expiresAt }, transaction: publicTransactionIdentity(tx), receipt: conversion.receipt ?? null, receiptValid, provider: CV.describeConversionProviders().find((p) => p.id === conversion.provider) ?? null } };
  },

  "GET /api/proof/concordium/:id": async ({ params }) => {
    const payment = await CC.paymentByIdPublic(params.id!);
    if (!payment) return { status: 404, body: { error: "No such Concordium payment." } };
    const tx = concordiumTransactionIdentity(payment);
    // Proof graph: include the recorded authority chain (blocks) and the settlement journal entry with its
    // postings and whether they balance, so a verifier can follow the payment end to end.
    const db = getDb();
    const chainBlocks = payment.chainIds?.length
      ? await db.select().from(blocks).where(inArray(blocks.id, payment.chainIds))
      : [];
    // Public proof contract: enough to verify the signed authority and the chain transaction, and deliberately
    // no private organization accounting records. No journal entry id, ledger account id, private reference or
    // raw posting; no live spent/reserved counters. Balanced is a designed public verification result only.
    let journal: { balanced: boolean; postingCount: number } | null = null;
    if (typeof payment.settlementEntryId === "number") {
      const entry = await db.query.journalEntries.findFirst({ where: eq(journalEntries.id, payment.settlementEntryId) });
      if (entry) {
        const postings = await db.select().from(journalPostings).where(eq(journalPostings.entryId, entry.id));
        const sums = new Map<string, bigint>();
        for (const p of postings) sums.set(p.assetId, (sums.get(p.assetId) ?? 0n) + BigInt(String(p.atomic)));
        const balanced = postings.length > 0 && [...sums.values()].every((v) => v === 0n);
        journal = { balanced, postingCount: postings.length };
      }
    }
    return { body: { scope: "public", payment: { id: payment.id, direction: payment.direction, status: payment.status, network: payment.network, asset: { id: payment.assetId, symbol: payment.assetSymbol, decimals: payment.decimals }, amountAtomic: payment.amountAtomic, transaction: payment.transactionHash, finality: payment.finality, createdAt: payment.createdAt, finalizedAt: payment.finalizedAt }, transaction: publicTransactionIdentity(tx), receipt: payment.receipt ?? null, authority: { rootId: payment.rootId, chainIds: payment.chainIds ?? [], blocks: chainBlocks.map((b) => ({ id: b.id, holder: b.holderLabel, limit: b.caps?.limit ?? null, currency: b.caps?.currency ?? null, notAfter: b.caps?.notAfter ?? null })) }, journal } };
  },

  "GET /api/agents": async () => ({ body: { agents: await G.recentAgents(12) } }),

  /** Public profile of one agent, by key or by account number. */
  "GET /api/agents/:key": async ({ params }) => {
    let key = params.key!;
    if (!KEY.test(key)) {
      const acct = /^(acct:)?[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/i.test(key) ? await G.accountByNumber(key) : null;
      if (!acct) return { status: KEY.test(key) ? 404 : 400, body: { error: "Not an agent key or a known account number." } };
      key = acct.agent;
    }
    const p = await G.publicAgentProfile(key);
    if (!p) return { status: 404, body: { error: "No agent with that key has been seen by this gateway." } };
    // Public identity only: balances, ledger, limits, refused requests and card terms belong to the organization.
    return { body: { ...p, mode: railMode(), demo: await isDemoAgent(key), bankDemo: await isBankDemoAgent(key) } };
  },

  /**
   * An agent's own operational view: balance, cards and receiving details. Signed by the agent's own key, because
   * these are private to the agent (the public profile is identity only). A signed read is not a session.
   */
  "POST /api/agents/self": async ({ body }) => {
    const p = z.object({ signed: z.object({ request: z.any(), sig: z.string(), by: z.string().regex(KEY) }) }).safeParse(body);
    if (!p.success) return { status: 401, body: { error: "Sign the request with the agent's own key." } };
    const key = p.data.signed.by;
    if (p.data.signed.request?.subject !== key || !(await E.verifyReadSignature(p.data.signed as never, "treasury", key))) {
      return { status: 401, body: { error: "A signed read may only read the agent that signed it." } };
    }
    const full = await G.agentProfile(key);
    if (!full) return { status: 404, body: { error: "No agent with that key has been seen by this gateway." } };
    return { body: {
      key: full.key, account: full.account, label: full.label, receives: full.receives, balance: full.balance,
      balanceMinor: full.balance?.minor ?? null, balanceFrozen: full.balance?.frozen ?? false, perPaymentMinor: full.balance?.perPaymentMinor ?? null,
      cards: await B.cardsOf(key),
    } };
  },

  /** An agent's record, signed by the gateway so the agent can show it to anyone. */
  "GET /api/agents/:key/reference": async ({ params }) => {
    if (!KEY.test(params.key!)) return { status: 400, body: { error: "Not an agent key." } };
    const r = await G.reference(params.key!);
    return r ? { body: { reference: r } } : { status: 404, body: { error: "No agent with that key has been seen by this gateway." } };
  },

  /** One owner's treasury: every envelope sealed with that key, the agents under them, and where the money went. */
  "POST /api/treasury/:principal": async ({ params, body }) => {
    if (!KEY.test(params.principal!)) return { status: 400, body: { error: "Not an owner key." } };
    if (!(await ownerAsks(body, params.principal!))) return { status: 401, body: { error: "A treasury is shown only to its owner. Sign the request with the owner's key." } };
    const t = await G.treasury(params.principal!);
    return t ? { body: t } : { status: 404, body: { error: "No envelope has been sealed with that key." } };
  },

  /** Check that owner's recent payments against PayPal's own records. */
  "POST /api/treasury/:principal/reconcile": async ({ params, body }) => {
    if (!KEY.test(params.principal!)) return { status: 400, body: { error: "Not an owner key." } };
    if (!(await ownerAsks(body, params.principal!))) return { status: 401, body: { error: "A treasury is shown only to its owner. Sign the request with the owner's key." } };
    const r = await G.reconcileTreasury(params.principal!);
    return r ? { body: r } : { status: 404, body: { error: "No envelope has been sealed with that key." } };
  },

  /** Open an account that can receive: signed by the agent's key and by its owner's key. */
  "POST /api/accounts": async ({ body, scope }) => {
    const { signed } = z.object({ signed: z.object({ body: z.any(), agentSig: z.string(), ownerSig: z.string() }) }).parse(body);
    const a = await G.openAccount(signed as never, scope?.orgId ?? null);
    return { body: { account: a.account, payee: E.accountPayee(a.agent), agent: a.agent, label: a.label, owner: a.ownerName, settlesTo: G.maskEmail(a.settleTo), holds: a.mode === "hold", perPaymentMinor: a.perPaymentMinor, balanceMinor: a.balanceMinor } };
  },

  /** An agent moves money out of its own balance: to another account, to a PayPal address, or back to its owner. */
  "POST /api/bank/transfer": async ({ body }) => {
    const { signed } = z.object({ signed: z.object({ request: z.any(), sig: z.string() }) }).parse(body);
    const r = await B.transfer(signed as never);
    return {
      status: r.status === "DENIED" ? 403 : r.status === "FAILED" ? 502 : 200,
      body: { status: r.status, duplicate: r.duplicate, transferId: r.transfer?.id ?? null, reasons: withMeaning(r.reasons), balanceMinor: r.balanceMinor, paypal: r.transfer?.payoutBatchId ? { payoutBatchId: r.transfer.payoutBatchId, payoutStatus: r.transfer.payoutStatus } : null, receipt: r.receipt },
    };
  },
  /** The owner freezes or unfreezes an agent's account. */
  "POST /api/bank/freeze": async ({ body }) => {
    const { signed } = z.object({ signed: z.object({ request: z.any(), sig: z.string(), by: z.string() }) }).parse(body);
    const a = await B.freeze(signed as never);
    return { body: { account: a.account, agent: a.agent, label: a.label, frozen: Boolean(a.frozenAt), balanceMinor: a.balanceMinor } };
  },
  /** An agent issues a card on its balance: one merchant, a cap per charge, a number of charges, a spacing, an expiry. */
  "POST /api/cards": async ({ body }) => {
    const { signed } = z.object({ signed: z.object({ body: z.any(), sig: z.string() }) }).parse(body);
    const c = await B.issueCard(signed as never);
    return { body: await B.cardById(c.id) };
  },
  /** The merchant a card is locked to charges it. Signed by the merchant's key. */
  "POST /api/cards/charge": async ({ body }) => {
    const { signed } = z.object({ signed: z.object({ request: z.any(), sig: z.string() }) }).parse(body);
    const r = await B.charge(signed as never);
    return {
      status: r.status === "DENIED" ? 403 : r.status === "FAILED" ? 502 : 200,
      body: {
        status: r.status, duplicate: r.duplicate, chargeId: r.transfer?.id ?? null, reasons: withMeaning(r.reasons),
        card: r.card ? { id: r.card.id, state: B.cardState(r.card), charges: r.card.charges, maxCharges: r.card.maxCharges } : null,
        paypal: r.transfer?.payoutBatchId ? { payoutBatchId: r.transfer.payoutBatchId, payoutStatus: r.transfer.payoutStatus } : null, receipt: r.receipt,
      },
    };
  },
  /** The card's holder, or the owner of its account, cancels it. */
  "POST /api/cards/cancel": async ({ body }) => {
    const { signed } = z.object({ signed: z.object({ request: z.any(), sig: z.string(), by: z.string() }) }).parse(body);
    const c = await B.cancelCard(signed as never);
    return { body: await B.cardById(c.id) };
  },
  /** Every card agents have issued here, and the accounts that could issue one. */
  "GET /api/cards": async ({ scope }) => {
    const [cards, books] = await Promise.all([B.allCards(60, scope), B.position(scope)]);
    const accounts = await Promise.all(books.accounts.map(async (a) => ({ agent: a.agent, label: a.label, owner: a.owner, balanceMinor: a.balanceMinor, keepsIncome: a.mode === "hold", /** A built-in demo agent: its page has buttons that issue and charge a card. A real agent signs with its own key. */ demo: await isBankDemoAgent(a.agent) })));
    return { body: { mode: railMode(), cards, accounts } };
  },
  /** A card's signed terms, what has been used, and every attempt to charge it. Nothing in it is secret. */
  "GET /api/cards/:id": async ({ params, scope }) => {
    const c = await B.cardById(params.id!, scope);
    return c ? { body: c } : { status: 404, body: { error: "No such card." } };
  },
  /** The books: every balance, and whether they add up. */
  // The organization's own books. The deployment-level provider figures (`reserves`, provider statement) span
  // every organization and are operator-level reporting: they are only returned with the operator credential.
  "GET /api/bank": async ({ scope, headers }) => {
    const operator = operatorRequest(headers);
    return { body: { ...(await B.position(scope)), scope: scope ? "organization" : "deployment", ...(operator ? { reserves: await K.reserves(), reservesScope: "deployment" } : {}) } };
  },
  /** PayPal's own statement of the gateway's account, compared line by line with the captures and payouts recorded here. */
  "GET /api/bank/statement": async ({ headers }) => {
    if (!operatorRequest(headers)) return { status: 403, body: { error: "The provider statement is deployment-level and spans every organization, so it needs the operator credential (set ENVELOPE_OPERATOR_SECRET and send it as a bearer token)." } };
    return { body: { ...(await K.statement()), scope: "deployment" } };
  },
  /** Controlled legacy USD bridge. Operator action: posts deterministic opening entries once per legacy account. */
  "POST /api/accounting/bridge/legacy-usd": async ({ body, headers }) => {
    const secret = process.env.ENVELOPE_OPERATOR_SECRET;
    if (!secret) return { status: 503, body: { error: "The legacy USD bridge is an operator action and is switched off until ENVELOPE_OPERATOR_SECRET is configured." } };
    if (!operatorRequest(headers)) return { status: 403, body: { error: "The legacy USD bridge is an operator action. Present the operator bearer credential." } };
    const b = z.object({ orgId: z.string().min(1).max(200), actor: z.string().min(1).max(200) }).parse(body);
    return { body: await ACC.postLegacyUsdBridge({ orgId: b.orgId, actor: b.actor }) };
  },
  /** Read-only unified reconciliation: legacy books, provider positions and asset journal, side by side. Posts nothing. */
  "GET /api/accounting/reconciliation": async ({ scope, headers }) => {
    if (!scope) return { status: 401, body: { error: "Sign in to read reconciliation." } };
    const org = await ACC.unifiedReconciliation(scope.orgId);
    return { body: { ...org, ...(operatorRequest(headers) ? { deployment: await ACC.deploymentReconciliation() } : {}) } };
  },
  /** An agent that kept a payment gives it back: its balance is debited and PayPal refunds the capture to the owner. */
  "POST /api/bank/refund": async ({ body }) => {
    const b = z.object({ signed: z.object({ request: z.any(), sig: z.string() }) }).parse(body);
    const r = await B.refund(b.signed as never);
    return { status: r.status === "REFUNDED" ? 200 : r.status === "PENDING" ? 202 : r.status === "FAILED" ? 502 : 403, body: { ...r, reasons: withMeaning(r.reasons) } };
  },
  "GET /api/bank/transfers/:id": async ({ params, scope }) => {
    const t = await B.transferById(params.id!, scope);
    return t ? { body: t } : { status: 404, body: { error: "No such transfer." } };
  },

  // ---- Conversions: human-authorized, organization-scoped (Stage 5) ----
  // Human-authorized routes use the signed-in user's organization. The autonomous agent route (Stage 3)
  // requires a signed asset-aware conversion authority chain plus a signed intent; there is no session.
  "GET /api/conversions": async ({ scope }) => scope ? { body: { scope: "organization", conversions: await CV.conversionsFor(scope.orgId) } } : NO_SESSION,
  "GET /api/conversions/reviews": async ({ scope }) => scope ? { body: { scope: "organization", reviews: await CV.conversionReviewsFor(scope.orgId) } } : NO_SESSION,
  "GET /api/conversions/assets": async () => ({ body: { assets: listAssets() } }),
  "GET /api/conversions/providers": async () => ({ body: { providers: CV.describeConversionProviders() } }),
  /**
   * Autonomous agent conversion: signed authority chain + signed conversion intent. The organization comes
   * from the root issuer's principal mapping and the agent account must belong to it; the body never names
   * the organization. The service requests a fresh quote, enforces the signed caps and aggregate budget,
   * reserves source funds in the asset journal and executes in one request. Production still refuses a
   * non-live provider. No human session is involved because the signed authority is the authorization.
   */
  "POST /api/conversions/agent": async ({ body }) => {
    const b = z.object({
      authority: z.object({
        chain: z.array(z.any()).min(1).max(8),
        intent: z.object({ request: z.any(), sig: z.string().min(1) }),
      }),
    }).parse(body);
    const conversion = await CV.executeAgentConversion({ authority: b.authority as Parameters<typeof CV.executeAgentConversion>[0]["authority"] });
    return { body: { scope: "agent", conversion, transaction: conversionTransactionIdentity(conversion) } };
  },
  "POST /api/conversions/quotes": async ({ body, scope }) => {
    if (!scope) return NO_SESSION;
    const b = z.object({
      providerId: z.string().min(1).max(40).optional(),
      fromAssetId: z.string().min(1).max(120), toAssetId: z.string().min(1).max(120),
      fromAmountAtomic: z.string().regex(/^\d{1,78}$/),
    }).parse(body);
    const r = await CV.requestQuote({ orgId: scope.orgId, providerId: b.providerId, fromAssetId: b.fromAssetId, toAssetId: b.toAssetId, fromAmountAtomic: b.fromAmountAtomic });
    return { body: { quote: r.quote, conversion: r.conversion, provider: r.provider } };
  },
  "GET /api/conversions/quotes/:id": async ({ params, scope }) => {
    if (!scope) return NO_SESSION;
    const quote = await CV.quoteById(scope.orgId, params.id!);
    return quote ? { body: { quote } } : { status: 404, body: { error: "No such quote." } };
  },
  /** A person authorizes one quoted conversion. The owner is always the caller's organization, never the body. */
  "POST /api/conversions/:id/authorize": async ({ params, body, scope }) => {
    if (!scope) return NO_SESSION;
    const b = z.object({
      ref: z.string().trim().min(1).max(200),
      // The caller must have seen the exact quote they authorize; a changed quote is refused, not silently accepted.
      expectedQuoteFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
      bounds: z.object({
        maxFromAtomic: z.string().regex(/^\d{1,78}$/).optional(),
        maxFeeAtomic: z.string().regex(/^\d{1,78}$/).optional(),
        minToAtomic: z.string().regex(/^\d{1,78}$/).optional(),
        maxSlippageBps: z.number().int().min(0).max(10_000).optional(),
      }).optional(),
    }).parse(body);
    const conv = await CV.conversionById(scope.orgId, params.id!);
    if (!conv) return { status: 404, body: { error: "No such conversion." } };
    const row = await CV.authorizeConversion({
      orgId: scope.orgId, quoteId: conv.quoteId, ref: b.ref,
      owner: { ownerKind: "organization", ownerId: scope.orgId },
      authorizedBy: scope.userId, expectedQuoteFingerprint: b.expectedQuoteFingerprint, bounds: b.bounds,
    });
    return { body: { conversion: row } };
  },
  /** Propose returning reserved source funds of a stuck conversion. Needs a second person to approve. */
  "POST /api/conversions/:id/reviews": async ({ params, body, scope }) => {
    if (!scope) return NO_SESSION;
    const b = z.object({
      action: z.literal("RELEASE"),
      reason: z.string().trim().min(10).max(500),
      evidence: z.string().trim().min(10).max(500),
    }).parse(body);
    const review = await CV.proposeConversionReview({
      orgId: scope.orgId, conversionId: params.id!, action: b.action, reason: b.reason, evidence: b.evidence, proposedBy: scope.userId,
    });
    return { body: { review } };
  },
  /** Approve or reject one proposal. The server refuses the proposer as decider, whatever their role. */
  "POST /api/conversions/reviews/:id/decide": async ({ params, body, scope }) => {
    if (!scope) return NO_SESSION;
    const b = z.object({ decision: z.enum(["APPROVE", "REJECT"]), note: z.string().trim().max(500).optional() }).parse(body);
    const out = await CV.decideConversionReview({
      orgId: scope.orgId, reviewId: params.id!, decision: b.decision, note: b.note, decidedBy: scope.userId,
    });
    return { body: out };
  },
  "POST /api/conversions/:id/reserve": async ({ params, scope }) => {
    if (!scope) return NO_SESSION;
    const r = await CV.reserveConversion({ orgId: scope.orgId, conversionId: params.id! });
    return { body: r };
  },
  "POST /api/conversions/:id/execute": async ({ params, scope }) => scope
    ? { body: { conversion: await CV.executeConversion({ orgId: scope.orgId, conversionId: params.id! }) } }
    : NO_SESSION,
  /** Explicit provider read-back. This contacts the provider, so it is its own permission and rate-limited route. */
  "POST /api/conversions/:id/readback": async ({ params, scope }) => scope
    ? { body: { conversion: await CV.readConversion({ orgId: scope.orgId, conversionId: params.id! }) } }
    : NO_SESSION,
  "GET /api/conversions/:id": async ({ params, scope }) => {
    if (!scope) return NO_SESSION;
    const conversion = await CV.conversionById(scope.orgId, params.id!);
    if (!conversion) return { status: 404, body: { error: "No such conversion." } };
    const events = await CV.conversionEventsFor(scope.orgId, conversion.id);
    const reviews = await CV.conversionReviewsFor(scope.orgId, { conversionId: conversion.id });
    const receiptValid = conversion.receipt ? await CV.verifyConversionReceipt(conversion.receipt) : null;
    return { body: { scope: "organization", conversion, transaction: conversionTransactionIdentity(conversion), events, reviews, receiptValid, provider: CV.describeConversionProviders().find((p) => p.id === conversion.provider) ?? null } };
  },

  /**
   * The members of the session's organization, and the invitations still outstanding. The organization comes from
   * the session, never from the request, so there is no id here to point at somebody else's roster.
   */
  "GET /api/organizations/members": async ({ scope }) => ({ body: await M.organizationMembers(scope) }),
  "GET /api/organizations/audit": async ({ scope }) => ({ body: await O.organizationAuditHistory(scope) }),
  /**
   * Invite an address at a role. The role may not carry a permission the caller lacks, and the response is the only
   * copy of the one-time link: the row keeps a hash of it.
   */
  "POST /api/organizations/invitations": async ({ body, scope }) => {
    const b = z.object({ email: z.string().max(320), role: z.string(), ttlHours: z.number().optional() }).parse(body);
    return { status: 201, body: await M.createOrganizationInvitation({ scope, email: b.email, role: b.role, ttlHours: b.ttlHours }) };
  },
  /** Withdraw a pending invitation by id. One this organization does not hold is a 404, like any other record. */
  "POST /api/organizations/invitations/:id/revoke": async ({ params, scope }) => ({ body: await M.revokeOrganizationInvitation(scope, params.id) }),
  /**
   * Change an existing member's role. No authority may be handed out that the caller does not hold, and none may
   * be taken away that they do not hold either, so an admin can neither make nor demote an owner.
   */
  "POST /api/organizations/members/:userId/role": async ({ params, body, scope }) => {
    const b = z.object({ role: z.string() }).parse(body);
    return { body: await M.changeOrganizationMemberRole({ scope, userId: params.userId, role: b.role }) };
  },
  /** Revoke a member's membership. The row is kept as `REVOKED` with who did it and when. */
  "POST /api/organizations/members/:userId/remove": async ({ params, scope }) => ({
    body: await M.removeOrganizationMember(scope, params.userId),
  }),

  /** The money boundary. Anyone may call it; the only thing that matters is what the signatures say. */
  "POST /api/gateway/spend": async ({ body }) => {
    const b = z.object({ signed: signedIntent, note: z.string().max(500).optional() }).parse(body);
    const r = await G.spend(b.signed as never, b.note);
    return { status: spendStatus(r.status), body: spendOut(r) };
  },

  /** Set money aside for a payee before work starts. Returns a note the payee can verify. */
  "POST /api/gateway/promise": async ({ body }) => {
    const b = z.object({ signed: signedIntent, note: z.string().max(500).optional() }).parse(body);
    const r = await G.promise(b.signed as never, b.note);
    return { status: spendStatus(r.status), body: { ...spendOut(r), promiseId: r.status === "PROMISED" ? r.spend!.id : null, expiresAt: r.spend?.promiseExpiresAt ?? null, note: r.note } };
  },

  /** The maker of a promise pays it or releases it. */
  "POST /api/gateway/keep": async ({ body }) => {
    const b = z.object({ signed: z.object({ request: z.any(), sig: z.string(), by: z.string() }), note: z.string().max(500).optional() }).parse(body);
    const r = await G.keep(b.signed as never, b.note);
    return { status: spendStatus(r.status === "LAPSED" && (b.signed.request as { action?: string })?.action === "release" ? "OK" : r.status), body: spendOut(r) };
  },

  /** The key a promise named signs that the work is delivered and accepted; that signature pays it. */
  "POST /api/gateway/accept": async ({ body }) => {
    const b = z.object({ signed: z.object({ request: z.any(), sig: z.string(), by: z.string() }) }).parse(body);
    const r = await G.accept(b.signed as never);
    // A decline that released the money did what was asked: that is a success, like an agent releasing its own promise.
    const declined = (b.signed.request as { decline?: unknown } | null)?.decline === true && r.status === "LAPSED";
    return { status: declined ? 200 : spendStatus(r.status), body: spendOut(r) };
  },

  /** "Is this agent good for the money?" Read-only; moves no money. */
  "POST /api/gateway/standing": async ({ body }) => {
    const b = z.object({ hello: signedIntent }).parse(body);
    const s = await G.standing(b.hello as never);
    return { body: { standing: s, meanings: Object.fromEntries(s.reasons.map((x) => [x.code, REASON_TEXT[x.code]])) } };
  },

  /** Tell the gateway about a split so the owner can see and revoke it. Optional: splits verify without it. */
  "POST /api/gateway/announce": async ({ body }) => {
    const { chain } = z.object({ chain: z.array(z.any()).min(2).max(8) }).parse(body);
    return { body: await G.announce(chain) };
  },

  /** Revoke an envelope (signed by the owner or by a holder above it). Revoking the root closes it and releases the PayPal hold. */
  "POST /api/gateway/revoke": async ({ body }) => {
    const { signed } = z.object({ signed: z.object({ request: z.any(), sig: z.string(), by: z.string() }) }).parse(body);
    const r = await G.revoke(signed as never);
    return { body: { block: { id: r.block.id, revokedAt: r.block.revokedAt }, root: { status: r.root.status, capturedMinor: r.root.capturedMinor, refundedMinor: r.root.refundedMinor, releasedMinor: r.root.releasedMinor } } };
  },

  // ---- Provider-independent execution: signed authority, execution intent, single-use permit ----

  /** Register a root execution authority signed by its human principal. No provider, no funds. */
  "POST /api/execution/authorities": async ({ body, scope }) => {
    const b = z.object({ chain: z.array(z.any()).length(1), orgId: z.string().max(120).optional() }).parse(body);
    const authority = await X.registerAuthority(b.chain as never, { orgId: scope?.orgId ?? b.orgId ?? null });
    const status = await X.authorityStatus(authority.rootId);
    return { status: 201, body: { authority, remaining: status?.blocks ?? [] } };
  },

  /** Tell the gateway about a narrowed delegation so it can be checked and revoked. */
  "POST /api/execution/authorities/announce": async ({ body }) => {
    const { chain } = z.object({ chain: z.array(z.any()).min(2).max(8) }).parse(body);
    return { body: await X.announceAuthority(chain as never) };
  },

  /** Revoke an authority block and every block below it (signed by the principal, holder, or granting holder). */
  "POST /api/execution/authorities/revoke": async ({ body }) => {
    const { signed } = z.object({ signed: z.object({ request: z.any(), sig: z.string(), by: z.string() }) }).parse(body);
    return { body: await X.revokeAuthority(signed as never) };
  },

  /** Budget standing, decisions and attempts, read with the principal's own signed read request. */
  "POST /api/execution/authorities/:root/status": async ({ params, body }) => {
    const { signed } = z.object({ signed: z.object({ request: z.any(), sig: z.string(), by: z.string() }) }).parse(body);
    const status = await X.authorityStatus(params.root!);
    if (!status) return { status: 404, body: { error: "No such execution authority." } };
    const ok = signed.by === status.root.raw.body.issuer && (await E.verifyReadSignature(signed as never, "treasury", params.root!));
    if (!ok) return { status: 401, body: { error: "Sign the status request with the principal's key." } };
    return { body: status };
  },

  /** Submit a signed execution intent. Refused, paused for approval, or given a single-use permit. */
  "POST /api/execution/intents": async ({ body, scope }) => {
    const b = z.object({ signed: z.object({ intent: z.any(), sig: z.string(), chain: z.array(z.any()).min(1).max(8) }), orgId: z.string().max(120).optional() }).parse(body);
    const r = await X.submitIntent(b.signed as never, { orgId: scope?.orgId ?? b.orgId ?? null });
    return { status: r.status === "DENIED" ? 403 : r.status === "AWAITING_APPROVAL" ? 202 : 200, body: r };
  },

  /** Present a permit to its named execution adapter. A permit can be claimed exactly once. */
  "POST /api/execution/permits/execute": async ({ body }) => {
    const b = z.object({ permit: z.object({ permit: z.any(), sig: z.string() }), adapter: z.string().max(80).optional(), metadata: z.record(z.string(), z.any()).optional() }).parse(body);
    const r = await X.executePermit(b.permit as never, { ...(b.adapter ? { adapterId: b.adapter } : {}), ...(b.metadata ? { metadata: b.metadata } : {}) });
    return { status: r.ok ? 200 : r.status === "IN_DOUBT" ? 202 : 409, body: r };
  },

  /** Ask the adapter again about an in-doubt attempt. Never invents an outcome. */
  "POST /api/execution/attempts/:id/reconcile": async ({ params }) => {
    const r = await X.reconcileAttempt(params.id!);
    return { status: r.status === "IN_DOUBT" ? 202 : 200, body: r };
  },

  // ---- Concordium: agent identity, badge verification, wallet binding, x402 payments ----

  /** The Agent Card for one agent: public, curated, and the exact bytes a registry hashes. */
  "GET /api/agents/:key/card": CC.agentCard,
  /** The CIS-8004 registration and wallet binding this gateway confirmed for one agent. Identity only. */
  "GET /api/agents/:key/concordium": CC.concordiumIdentity,
  /** What this deployment is configured to do with Concordium, and what it is not. */
  "GET /api/concordium/status": async () => CC.concordiumStatus(),
  /** Check a badge: active registration, trusted registry, card hash, Envelope extension. */
  "POST /api/concordium/badge/verify": CC.verifyBadgeEndpoint,
  /** Ask for a fresh, single-use challenge to bind an Envelope key to a Concordium account. */
  "POST /api/concordium/bindings": CC.createBinding,
  /** Present both proofs against one challenge. */
  "POST /api/concordium/bindings/verify": CC.verifyBinding,
  "POST /api/concordium/roots": async ({ body, scope }) => scope ? CC.registerDirectWalletRootEndpoint(body as { chain: unknown; principalName?: string; title?: string }, scope.orgId) : NO_SESSION,
  /** Record a registration the gateway itself read from the registry and checked. */
  "POST /api/concordium/identities": CC.recordIdentity,
  /** Verify a signed Concordium payment intent, reserve the budget, and ask the signer for a proposal. */
  "POST /api/concordium/payments/prepare": CC.preparePayment,
  /** Ask the facilitator to verify and settle a payment payload, then read its finality. */
  "POST /api/concordium/payments/:id/settle": CC.settlePayment,
  "POST /api/concordium/payments/:id/reverse": CC.reversePayment,
  "POST /api/concordium/payments/:id/recover": CC.recoverPayment,
  "POST /api/concordium/recover": CC.recoverInDoubt,
  /** What this gateway recorded about one chain payment. */
  "GET /api/concordium/payments/:id": CC.paymentStatus,
  /** Merchant side: the 402 that names the price. */
  "GET /api/x402/:resource": CC.x402Challenge,
  /** Merchant side: take the x-payment header, settle it, and only then release the resource. */
  "POST /api/x402/:resource": CC.x402Settle,

  /** The gateway's public key, so receipts, statements and promise notes can be checked offline. */
  "GET /api/gateway/key": async () => ({ body: { publicKey: (await G.gatewayKey()).publicKey, signs: [...G.RECEIPT_VERSIONS, G.STANDING_VERSION, G.PROMISE_NOTE_VERSION] } }),

  /** DEMO: create the console's scripted agents for a draft envelope; returns the key to seal it for. */
  "POST /api/demo/agents": async ({ body }) => {
    if (!demoEnabled()) return DEMO_OFF;
    const { draftId } = z.object({ draftId: z.string().regex(/^draft_[A-Za-z0-9_-]{8,40}$/) }).parse(body);
    return { body: await createDemoAgents(draftId) };
  },

  /** DEMO: the agent on the other side of the table, with an account that can receive. */
  "GET /api/demo/counterparty": async () => {
    if (!demoEnabled()) return DEMO_OFF;
    return { body: await ensureCounterparty() };
  },

  /** DEMO: one scripted agent step. It goes through the same gateway code as any external agent. */
  "POST /api/demo/act": async ({ body }) => {
    if (!demoEnabled()) return DEMO_OFF;
    const b = z.object({ rootId: z.string().max(60), action: z.enum(DEMO_ACTIONS), owner: z.unknown().optional() }).parse(body);
    if (!(await ownerOfRootAsks(b.owner, b.rootId))) return NOT_OWNER;
    const r = await act(b.rootId, b.action);
    return { body: { action: r.action, narration: r.narration, status: r.result?.status ?? null, reasons: withMeaning(r.result?.reasons ?? []) } };
  },

  /** DEMO: the built-in earning agent uses its balance, or its owner freezes it. Same bank code as POST /api/bank/transfer. */
  "POST /api/demo/bank": async ({ body }) => {
    if (!demoEnabled()) return DEMO_OFF;
    const b = z.object({ action: z.enum(BANK_ACTIONS) }).parse(body);
    const r = await bankAct(b.action);
    return { body: { ...r, reasons: withMeaning(r.reasons) } };
  },

  /** DEMO: carry out one tool call a language model made while playing a built-in agent. The gateway decides. */
  "POST /api/demo/tool": async ({ body }) => {
    if (!demoEnabled()) return DEMO_OFF;
    const b = z.object({ rootId: z.string().max(60), agent: z.enum(TOOL_AGENTS), tool: z.string().max(40), args: z.record(z.string(), z.unknown()).default({}), owner: z.unknown().optional() }).parse(body);
    if (!(await ownerOfRootAsks(b.owner, b.rootId))) return NOT_OWNER;
    const r = await runTool(b.rootId, b.agent, b.tool, b.args);
    return { body: { text: r.text, status: r.status, reasons: withMeaning(r.reasons) } };
  },

  // ---- The auditor: an agent on the operator's side that can read and propose, and nothing else ----

  /** What the auditor can call: PayPal's own Agent Toolkit, cut down to its read tools, and the gateway's books. */
  "GET /api/auditor": async ({ headers }) => {
    const may = A.auditorMayAsk(headers);
    return { body: { mode: railMode(), locked: may !== "yes", keyConfigured: may !== "unconfigured", proposals: A.PROPOSAL_KINDS, tools: await A.auditorTools() } };
  },
  /** One read. A tool the auditor does not have is refused here, before anything is asked of PayPal. */
  "POST /api/auditor/read": async ({ body, headers }) => {
    const may = A.auditorMayAsk(headers);
    if (may !== "yes") return { status: may === "no" ? 401 : 503, body: { error: may === "no" ? "The auditor's reads show the operator's PayPal account. Present the operator's key." : "No operator key is configured (AUDITOR_SECRET), so the auditor is switched off on this gateway." } };
    const b = z.object({ tool: z.string().min(1).max(60), args: z.record(z.string(), z.unknown()).default({}) }).parse(body);
    const r = await A.auditorRead(b.tool, b.args);
    return { status: r.refused ? 403 : 200, body: r };
  },
  /** Does a proposal stand on the records, and whose signature would it take? Checks; changes nothing. */
  "POST /api/auditor/check": async ({ body, headers }) => {
    if (A.auditorMayAsk(headers) !== "yes") return { status: 401, body: { error: "Present the operator's key." } };
    const b = z.object({ kind: z.string().min(1).max(40), target: z.string().min(1).max(80) }).parse(body);
    return { body: await A.checkProposal(b.kind, b.target) };
  },
  /** DEMO, simulator only: a payer disputes the latest payment, as they could in PayPal's Resolution Center. The gateway is not told. */
  "POST /api/demo/dispute": async () => {
    if (!demoEnabled()) return DEMO_OFF;
    if (railMode() !== "simulated") return { status: 409, body: { error: "A dispute can be staged only on the simulator. On PayPal a payer opens one in the Resolution Center." } };
    const r = await A.stageDispute();
    return r ? { body: r } : { status: 409, body: { error: "There is no settled payment to dispute yet. Seal an envelope and let an agent pay first." } };
  },

  /** DEMO: have a built-in agent introduce itself to a payee. The result is checked through the public standing endpoint. */
  "POST /api/demo/hello": async ({ body }) => {
    if (!demoEnabled()) return DEMO_OFF;
    const b = z.object({ agent: z.string().regex(KEY), amountMinor: z.number().int().positive().max(1_000_00), payee: z.string().min(3).max(127), purpose: z.string().min(1).max(60) }).parse(body);
    return { body: { hello: await demoHello(b.agent, b) } };
  },
};

/** Find the handler for a method and path; ":name" segments become params. */
export function match(method: string, path: string): { handler: Handler; params: Record<string, string> } | null {
  const parts = path.split("?")[0]!.split("/").filter(Boolean);
  for (const [key, handler] of Object.entries(handlers)) {
    const [m, pattern] = key.split(" ") as [string, string];
    if (m !== method) continue;
    const want = pattern.split("/").filter(Boolean);
    if (want.length !== parts.length) continue;
    const params: Record<string, string> = {};
    if (want.every((w, i) => (w.startsWith(":") ? ((params[w.slice(1)] = decodeURIComponent(parts[i]!)), true) : w === parts[i]))) return { handler, params };
  }
  return null;
}

/** Run a handler and turn anything thrown into the same safe error bodies the server returns. */
export async function run(handler: Handler, input: Input): Promise<{ status: number; body: unknown }> {
  try {
    const out = await handler(input);
    await rail().flush(); // records of the rail's calls made during this request
    return { status: out.status ?? 200, body: out.body };
  } catch (e) {
    await rail().flush().catch(() => undefined);
    const { UserFacingError } = await import("../errors");
    if (e instanceof UserFacingError) return { status: e.status, body: { error: e.message } };
    if (e instanceof z.ZodError) return { status: 400, body: { error: "Invalid request", issues: e.issues.map((i) => i.path.join(".") + ": " + i.message) } };
    console.error("[envelope] unhandled", e);
    return { status: 500, body: { error: "Something went wrong. It has been logged." } };
  }
}
