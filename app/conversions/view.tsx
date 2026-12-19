"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client/api";
import { decimalToAtomic, formatAmount } from "@/lib/assets/amount";
import { SignInNotice } from "@/components/sign-in-notice";
import { Stamp } from "@/components/stationery";

type Asset = { id: string; symbol: string; name: string; decimals: number; status: string; category: string; chainId: string | null };
type Provider = { id: string; label: string; mode: string | null; live: boolean; configured: boolean; capabilities: { pairs: Array<{ fromAssetId: string; toAssetId: string }>; quote: boolean; execute: boolean; readBack: boolean } | null; error: string | null };
type Quote = { id: string; provider: string; providerMode: string; fromAssetId: string; toAssetId: string; fromAmountAtomic: string; feeAssetId: string; feeAtomic: string; toAmountAtomic: string; minToAtomic: string; rateNumerator: string; rateDenominator: string; slippageBps: number; expiresAt: string; fingerprint: string };
type Conversion = { id: string; quoteId: string; provider: string; providerMode: string; state: string; ref: string | null; fromAssetId: string; toAssetId: string; fromAmountAtomic: string; feeAssetId?: string; feeAtomic: string; toAmountAtomic: string; minToAtomic: string; receivedAtomic: string | null; actualFeeAtomic: string | null; quoteFingerprint: string; expiresAt: string; providerRef: string | null; failureCode: string | null; failureMessage: string | null; authorizedBy: string | null; authorizedAt: string | null; reserveEntryId: number | null; settlementEntryId: number | null; releaseEntryId: number | null; receipt: { gateway: string; issuedAt: string; providerRef: string | null; providerStatus: string | null; sig?: string } | null };
type Review = { id: string; conversionId: string; action: string; status: string; reason: string; evidence: string; proposedBy: string; proposedAt: string; decidedBy: string | null; decidedAt: string | null; decisionNote: string | null };
type Detail = { conversion: Conversion; events: Array<{ id: number; eventKey: string; kind: string; note: string; createdAt: string }>; reviews: Review[]; receiptValid: boolean | null; provider: Provider | null };

const MODE_TEXT = (mode: string | null | undefined): string => mode === "live" ? "Live provider" : mode === "sandbox" ? "Sandbox provider — no customer funds" : mode === "mock" ? "Mock provider — simulated, no real money" : mode === "simulated" ? "Simulated provider — no real money" : "Mode unknown";
const TONE = (state: string): "green" | "amber" | "red" | "grey" => state === "SETTLED" ? "green" : ["IN_DOUBT", "REVIEW_REQUIRED", "PENDING", "CONFIRMING", "SUBMITTED"].includes(state) ? "amber" : ["EXPIRED", "REJECTED", "FAILED", "REVERSED"].includes(state) ? "red" : "grey";

export function ConversionsView() {
  const [need, setNeed] = useState(false);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [list, setList] = useState<Conversion[] | null>(null);
  const [reviews, setReviews] = useState<Review[]>([]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [reason, setReason] = useState("");
  const [evidence, setEvidence] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [providerId, setProviderId] = useState("mock");
  const [fromId, setFromId] = useState("fiat:NGN");
  const [toId, setToId] = useState("stablecoin:USDC:solana");
  const [amount, setAmount] = useState("");
  const [ref, setRef] = useState("");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const assetOf = useCallback((id: string) => assets.find((a) => a.id === id), [assets]);
  const fmt = useCallback((atomic: string | null | undefined, assetId: string) => {
    if (atomic === null || atomic === undefined) return "—";
    try { return formatAmount(BigInt(String(atomic)), assetId); } catch { return `${atomic} (atomic units)`; }
  }, []);

  const openDetail = useCallback(async (id: string | null) => {
    setSelected(id);
    if (!id) { setDetail(null); return; }
    const r = await api<Detail>(`/api/conversions/${id}`);
    if (r.ok) setDetail(r.json); else setDetail(null);
  }, []);

  const load = useCallback(async () => {
    const [conv, ast, prov, rev] = await Promise.all([
      api<{ conversions: Conversion[] }>("/api/conversions"),
      api<{ assets: Asset[] }>("/api/conversions/assets"),
      api<{ providers: Provider[] }>("/api/conversions/providers"),
      api<{ reviews: Review[] }>("/api/conversions/reviews"),
    ]);
    if (conv.status === 401 || ast.status === 401) { setNeed(true); return; }
    if (ast.ok) setAssets(ast.json.assets);
    if (prov.ok) setProviders(prov.json.providers);
    if (rev.ok) setReviews(rev.json.reviews);
    if (conv.ok) setList(conv.json.conversions);
    if (selected) await openDetail(selected);
  }, [openDetail, selected]);

  useEffect(() => { void load(); }, [load]);

  async function askQuote() {
    setBusy("quote"); setErr(null); setQuote(null);
    try {
      const from = assetOf(fromId);
      if (!from) { setErr("Choose a source asset."); return; }
      let atomic: string;
      try { atomic = decimalToAtomic(amount.trim(), from.decimals).toString(); } catch (e) { setErr(e instanceof Error ? e.message : "Enter an amount in units, for example 10.50."); return; }
      if (atomic === "0") { setErr("The amount must be greater than zero."); return; }
      const r = await api<{ quote: Quote; conversion: Conversion; error?: string }>("/api/conversions/quotes", { method: "POST", body: { providerId, fromAssetId: fromId, toAssetId: toId, fromAmountAtomic: atomic } });
      if (!r.ok) { setErr(r.json.error ?? "The quote could not be requested."); return; }
      setQuote(r.json.quote);
      setSelected(r.json.conversion.id);
      await load();
      await openDetail(r.json.conversion.id);
    } finally { setBusy(null); }
  }

  async function act(id: string, action: "authorize" | "reserve" | "execute" | "readback") {
    const conv = list?.find((c) => c.id === id) ?? (selected === id ? detail?.conversion : null);
    if (action === "authorize" && !ref.trim()) { setErr("Enter a reference for this conversion first."); return; }
    setBusy(action); setErr(null);
    try {
      const body = action === "authorize" && conv ? { ref: ref.trim(), expectedQuoteFingerprint: conv.quoteFingerprint } : undefined;
      const r = await api<{ error?: string }>(`/api/conversions/${id}/${action}`, { method: "POST", body });
      if (!r.ok) setErr(r.json.error ?? "The step could not be completed.");
      await load();
      await openDetail(id);
    } finally { setBusy(null); }
  }

  async function propose(id: string) {
    if (reason.trim().length < 10 || evidence.trim().length < 10) { setErr("Write a reason and record the evidence (at least 10 characters each)."); return; }
    setBusy("propose"); setErr(null);
    try {
      const r = await api<{ error?: string }>(`/api/conversions/${id}/reviews`, { method: "POST", body: { action: "RELEASE", reason: reason.trim(), evidence: evidence.trim() } });
      if (!r.ok) setErr(r.json.error ?? "The review proposal could not be recorded.");
      else { setReason(""); setEvidence(""); }
      await load();
      await openDetail(id);
    } finally { setBusy(null); }
  }

  async function decide(reviewId: string, decision: "APPROVE" | "REJECT") {
    setBusy(`${decision}:${reviewId}`); setErr(null);
    try {
      const r = await api<{ error?: string }>(`/api/conversions/reviews/${reviewId}/decide`, { method: "POST", body: { decision } });
      if (!r.ok) setErr(r.json.error ?? "The review decision could not be recorded.");
      await load();
      if (selected) await openDetail(selected);
    } finally { setBusy(null); }
  }

  if (need) return <SignInNotice what="conversion book" />;
  if (!list) return <p className="label py-10">Opening the conversion book…</p>;

  const selectedConv = detail?.conversion ?? list.find((c) => c.id === selected) ?? null;

  return (
    <div className="space-y-12">
      <header className="grid items-end gap-6 lg:grid-cols-[1.2fr_1fr]">
        <div>
          <p className="label">Conversions</p>
          <h1 className="display mt-2 text-[clamp(2.2rem,5vw,3.6rem)]">Quote, authorize, <em>then move.</em></h1>
        </div>
        <p className="text-ink-2">A quote is only a quote. A signed-in person authorizes one quoted conversion at a time. Source funds are reserved in the asset journal before the provider is called. Uncertain provider outcomes stay in doubt and keep the reservation.</p>
      </header>

      {err && <p role="alert" className="border-l-2 border-red py-2 pl-3 text-sm text-red">{err}</p>}

      <section className="sheet p-5 sm:p-6" aria-label="New quote">
        <h2 className="label">1. Ask for a quote</h2>
        <p className="mt-2 text-sm text-ink-2">Quotes are exact integer amounts. A quote creates no obligation and moves no money.</p>
        <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
          <label className="block text-sm"><span className="label">Provider</span>
            <select className="field mt-1 w-full" value={providerId} onChange={(e) => setProviderId(e.target.value)}>
              {providers.map((p) => <option key={p.id} value={p.id}>{p.label}{p.configured ? ` · ${p.mode}` : " · not configured"}</option>)}
            </select>
          </label>
          <label className="block text-sm"><span className="label">From asset</span>
            <select className="field mt-1 w-full" value={fromId} onChange={(e) => setFromId(e.target.value)}>
              {assets.map((a) => <option key={a.id} value={a.id}>{a.symbol} · {a.id}</option>)}
            </select>
          </label>
          <label className="block text-sm"><span className="label">To asset</span>
            <select className="field mt-1 w-full" value={toId} onChange={(e) => setToId(e.target.value)}>
              {assets.map((a) => <option key={a.id} value={a.id}>{a.symbol} · {a.id}</option>)}
            </select>
          </label>
          <label className="block text-sm"><span className="label">Amount ({assetOf(fromId)?.symbol ?? "source"})</span>
            <input className="field mt-1 w-full" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="e.g. 1500.00" />
          </label>
          <div className="flex items-end">
            <button type="button" className="btn btn-ink w-full" onClick={askQuote} disabled={busy !== null || !amount.trim()}>{busy === "quote" ? "Asking…" : "Request quote"}</button>
          </div>
        </div>
        {assetOf(fromId) && <p className="mono mt-2 text-[.72rem] text-ink-3">{assetOf(fromId)!.name} · {assetOf(fromId)!.decimals} decimals · status {assetOf(fromId)!.status}</p>}
        {providers.filter((p) => !p.configured).map((p) => (
          <p key={p.id} className="mt-2 text-xs text-ink-2"><strong>{p.label}</strong> is not configured. {p.error}</p>
        ))}

        {quote && selectedConv && (
          <div className="mt-6 border-t-[1.5px] border-ink pt-5" data-testid="conversion-quote">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 className="title text-[1.25rem]">Quoted conversion</h3>
              <Stamp tone="grey">{MODE_TEXT(quote.providerMode)}</Stamp>
            </div>
            <dl className="mt-4 grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
              <div><dt className="label">You pay</dt><dd className="mt-0.5">{fmt(quote.fromAmountAtomic, quote.fromAssetId)} {assetOf(quote.fromAssetId)?.symbol}</dd></div>
              <div><dt className="label">Provider fee</dt><dd className="mt-0.5">{fmt(quote.feeAtomic, quote.feeAssetId)} {assetOf(quote.feeAssetId)?.symbol ?? quote.feeAssetId}</dd></div>
              <div><dt className="label">You receive (quoted)</dt><dd className="mt-0.5">{fmt(quote.toAmountAtomic, quote.toAssetId)} {assetOf(quote.toAssetId)?.symbol}</dd></div>
              <div><dt className="label">Protected minimum</dt><dd className="mt-0.5">{fmt(quote.minToAtomic, quote.toAssetId)} {assetOf(quote.toAssetId)?.symbol}</dd></div>
              <div><dt className="label">Rate (atomic)</dt><dd className="mono mt-0.5 break-all text-xs">{quote.rateNumerator} / {quote.rateDenominator}</dd></div>
              <div><dt className="label">Slippage tolerance</dt><dd className="mt-0.5">{quote.slippageBps} bps</dd></div>
              <div><dt className="label">Expires</dt><dd className="mt-0.5">{new Date(quote.expiresAt).toISOString().replace("T", " ").slice(0, 19)} UTC</dd></div>
              <div className="sm:col-span-2"><dt className="label">Quote fingerprint</dt><dd className="mono mt-0.5 break-all text-[.68rem]">{quote.fingerprint}</dd></div>
            </dl>
            <div className="mt-5 flex flex-col gap-3 border-t border-ink/20 pt-4 sm:flex-row sm:items-end">
              <label className="block flex-1 text-sm"><span className="label">2. Your reference for this conversion</span>
                <input className="field mt-1 w-full" value={ref} onChange={(e) => setRef(e.target.value)} placeholder="e.g. payroll-2026-01" maxLength={200} />
              </label>
              <button type="button" className="btn btn-ink" onClick={() => act(selectedConv.id, "authorize")} disabled={busy !== null || !ref.trim() || selectedConv.state !== "QUOTED"}>
                {busy === "authorize" ? "Authorizing…" : selectedConv.state === "QUOTED" ? "Authorize this quote" : `Already ${selectedConv.state}`}
              </button>
            </div>
            <p className="mt-2 text-xs text-ink-2">Authorizing records who you are, your reference and this exact fingerprint. It does not reserve or send funds yet.</p>
          </div>
        )}
      </section>

      <div className="grid items-start gap-x-10 gap-y-10 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        <section data-testid="conversions-list">
          <h2 className="label">Organization conversions</h2>
          {list.length === 0 ? <p className="mt-3 border-t-[1.5px] border-ink pt-4 text-sm text-ink-2">No conversion yet.</p> : (
            <ul className="ledger mt-3 border-t-[1.5px] border-ink">
              {list.slice().reverse().map((c) => (
                <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <button type="button" className="min-w-0 text-left" onClick={() => void openDetail(c.id)}>
                    <p className="text-[.95rem]">{fmt(c.fromAmountAtomic, c.fromAssetId)} {assetOf(c.fromAssetId)?.symbol} → {fmt(c.toAmountAtomic, c.toAssetId)} {assetOf(c.toAssetId)?.symbol}</p>
                    <p className="mono mt-0.5 break-all text-[.68rem] text-ink-3">{c.id} · {c.provider} ({MODE_TEXT(c.providerMode)}){c.ref ? ` · ref ${c.ref}` : ""}</p>
                  </button>
                  <div className="flex shrink-0 items-center gap-2">
                    <Stamp tone={TONE(c.state)}>{c.state}</Stamp>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <aside className="space-y-5">
          {!selectedConv ? <p className="text-sm text-ink-2">Select a conversion to see its lifecycle and next step.</p> : (
            <section className="sheet p-5 sm:p-6" data-testid="conversion-detail">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="label">Lifecycle</h2>
                <Stamp tone={TONE(selectedConv.state)}>{selectedConv.state}</Stamp>
              </div>
              <p className="mono mt-2 break-all text-[.7rem] text-ink-3">{selectedConv.id}</p>
              <p className="mt-2 text-sm"><strong>{MODEText(selectedConv)}</strong>{detail?.provider?.configured === false ? " · provider not configured" : ""}</p>
              {selectedConv.failureMessage && <p className="mt-2 text-sm text-red">{selectedConv.failureCode}: {selectedConv.failureMessage}</p>}
              <dl className="mt-4 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
                <div><dt className="label">Authorized by</dt><dd className="mt-0.5 break-all">{selectedConv.authorizedBy ?? "—"}</dd></div>
                <div><dt className="label">Reference</dt><dd className="mt-0.5 break-all">{selectedConv.ref ?? "—"}</dd></div>
                <div><dt className="label">Received (confirmed)</dt><dd className="mt-0.5">{fmt(selectedConv.receivedAtomic, selectedConv.toAssetId)} {assetOf(selectedConv.toAssetId)?.symbol}</dd></div>
                <div><dt className="label">Actual fee</dt><dd className="mt-0.5">{selectedConv.actualFeeAtomic === null ? "—" : `${fmt(selectedConv.actualFeeAtomic, selectedConv.fromAssetId)} ${assetOf(selectedConv.fromAssetId)?.symbol}`}</dd></div>
                <div><dt className="label">Provider reference</dt><dd className="mono mt-0.5 break-all text-xs">{selectedConv.providerRef ?? "—"}</dd></div>
                <div><dt className="label">Receipt signature</dt><dd className="mt-0.5">{detail?.receiptValid === null || detail?.receiptValid === undefined ? "No receipt yet" : detail.receiptValid ? "Verifies (record only, not provider settlement)" : "Does not verify"}</dd></div>
              </dl>

              <div className="mt-5 flex flex-wrap gap-2 border-t border-ink/20 pt-4">
                {selectedConv.state === "AUTHORIZED" && <button type="button" className="btn btn-ink btn-sm" onClick={() => act(selectedConv.id, "reserve")} disabled={busy !== null}>{busy === "reserve" ? "Reserving…" : "3. Reserve source funds"}</button>}
                {selectedConv.state === "RESERVED" && <button type="button" className="btn btn-ink btn-sm" onClick={() => act(selectedConv.id, "execute")} disabled={busy !== null}>{busy === "execute" ? "Submitting…" : "4. Execute with provider"}</button>}
                {["SUBMITTED", "PENDING", "CONFIRMING", "IN_DOUBT", "REVIEW_REQUIRED"].includes(selectedConv.state) && <button type="button" className="btn btn-ink btn-sm" onClick={() => act(selectedConv.id, "readback")} disabled={busy !== null}>{busy === "readback" ? "Asking provider…" : "Ask provider for the outcome"}</button>}
              </div>
              {["EXPIRED", "REJECTED", "FAILED", "REVERSED"].includes(selectedConv.state) && <p className="mt-3 text-xs text-ink-2">Reserved source funds were returned by the journal entry recorded for this outcome.</p>}
              {["IN_DOUBT", "REVIEW_REQUIRED"].includes(selectedConv.state) && <p className="mt-3 text-xs text-ink-2">The provider outcome is not confirmed. Reserved funds stay reserved. Use read-back; do not treat this as settled or failed.</p>}

              {["IN_DOUBT", "REVIEW_REQUIRED"].includes(selectedConv.state) && selectedConv.settlementEntryId === null && !reviews.some((r) => r.conversionId === selectedConv.id && r.status === "PROPOSED") && (
                <div className="mt-5 border-t border-ink/20 pt-4" data-testid="conversion-review-form">
                  <h3 className="label">Exception review: release reserved funds</h3>
                  <p className="mt-1 text-xs text-ink-2">Reserved funds stay reserved while the outcome is unknown. If the evidence shows the provider did not execute the conversion, one person proposes and a different person approves. Approval returns only the reserve and marks the conversion FAILED; it cannot mark it SETTLED.</p>
                  <label className="mt-3 block text-sm"><span className="label">Reason</span>
                    <input className="field mt-1 w-full" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="Why the reservation should be released" />
                  </label>
                  <label className="mt-3 block text-sm"><span className="label">Recorded evidence</span>
                    <textarea className="field mt-1 w-full" rows={2} value={evidence} onChange={(e) => setEvidence(e.target.value)} maxLength={500} placeholder="Provider statement or case reference and what it shows" />
                  </label>
                  <button type="button" className="btn btn-ink btn-sm mt-3" onClick={() => propose(selectedConv.id)} disabled={busy !== null || reason.trim().length < 10 || evidence.trim().length < 10}>{busy === "propose" ? "Recording proposal…" : "Propose release for a second person"}</button>
                </div>
              )}
              {detail && detail.reviews.length > 0 && (
                <div className="mt-5 border-t border-ink/20 pt-4">
                  <h3 className="label">Reviews for this conversion</h3>
                  <ul className="mt-2 space-y-2 text-xs">
                    {detail.reviews.slice().reverse().map((r) => (
                      <li key={r.id}><strong>{r.status}</strong> · proposed by {r.proposedBy} · {r.reason} · Evidence: {r.evidence}{r.decidedBy ? ` · decided by ${r.decidedBy}` : ""}</li>
                    ))}
                  </ul>
                </div>
              )}
              {detail && (
                <div className="mt-5 border-t border-ink/20 pt-4">
                  <h3 className="label">Event trail</h3>
                  <ol className="mt-2 space-y-2 text-xs">
                    {detail.events.slice().reverse().map((e) => (
                      <li key={e.id}><span className="mono text-ink-3">{new Date(e.createdAt).toISOString().replace("T", " ").slice(0, 19)} UTC</span> · {e.kind}{e.note ? ` — ${e.note}` : ""}</li>
                    ))}
                  </ol>
                </div>
              )}
            </section>
          )}
          {reviews.some((r) => r.status === "PROPOSED") && (
            <section className="sheet p-5 sm:p-6" data-testid="conversion-review-queue">
              <h2 className="label">Open review proposals</h2>
              <ul className="mt-3 space-y-3 text-sm">
                {reviews.filter((r) => r.status === "PROPOSED").map((r) => (
                  <li key={r.id} className="border-t border-ink/20 pt-3 first:border-t-0 first:pt-0">
                    <p className="break-all text-xs text-ink-3">{r.conversionId}</p>
                    <p className="mt-1"><strong>{r.action}</strong> · proposed by {r.proposedBy}</p>
                    <p className="mt-1 text-xs">Reason: {r.reason}</p>
                    <p className="mt-1 text-xs">Evidence: {r.evidence}</p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button type="button" className="btn btn-ink btn-sm" onClick={() => decide(r.id, "APPROVE")} disabled={busy !== null}>{busy === `APPROVE:${r.id}` ? "Approving…" : "Approve release"}</button>
                      <button type="button" className="btn btn-quiet btn-sm" onClick={() => decide(r.id, "REJECT")} disabled={busy !== null}>{busy === `REJECT:${r.id}` ? "Rejecting…" : "Reject"}</button>
                    </div>
                    <p className="mt-1 text-[.68rem] text-ink-3">A different person must approve. You cannot decide your own proposal.</p>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <p className="text-xs text-ink-3">Amounts are shown in each asset&rsquo;s own units, using its exact decimals. Mock, sandbox and live providers are labelled separately; a mock provider never moves real money.</p>
        </aside>
      </div>
    </div>
  );
}

function MODEText(c: Conversion): string {
  return MODE_TEXT(c.providerMode);
}
