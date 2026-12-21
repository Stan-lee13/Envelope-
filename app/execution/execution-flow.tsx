"use client";

import { useState } from "react";
import * as E from "@/lib/envelope/core";
import { sealAuthority, splitAuthority } from "@/lib/execution/authority";
import { createSignedIntent } from "@/lib/execution/intent";
import type { AuthorityChain, ExecutionCaps, ExecutionReceipt, SignedPermit } from "@/lib/execution/types";

type Step = { label: string; status: "ok" | "deny" | "pending" | "info"; detail?: string };
const RES = { kind: "resource" as const, unit: "api_calls" };

async function post<T = Record<string, unknown>>(url: string, body: unknown): Promise<{ ok: boolean; status: number; json: T }> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  let json: unknown = {};
  try { json = await r.json(); } catch { /* keep the status */ }
  return { ok: r.ok, status: r.status, json: json as T };
}

export function ExecutionFlow() {
  const [f, setF] = useState({
    client: "Acme Co", project: "Q1 launch", action: "execute.api_call", counterparty: "api:model.example",
    limit: "1000", perAction: "400", maxAmount: "250", purpose: "research", capability: "execute.api_call",
  });
  const [busy, setBusy] = useState(false);
  const [steps, setSteps] = useState<Step[]>([]);
  const [outcome, setOutcome] = useState<{ receipt: ExecutionReceipt | null; remaining: Array<{ label: string; limit: string; available: string }> } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });

  async function run(e: React.FormEvent) {
    e.preventDefault();
    setErr(null); setOutcome(null); setSteps([]); setBusy(true);
    const add = (s: Step) => setSteps((x) => [...x, s]);
    try {
      const limit = f.limit.trim(), perAction = f.perAction.trim(), maxAmount = f.maxAmount.trim();
      if (!/^\d+$/.test(limit) || !/^\d+$/.test(perAction) || !/^\d+$/.test(maxAmount)) throw new Error("Amounts must be positive whole numbers of units.");
      const [principal, ops, worker] = await Promise.all([E.generateKeyPair(), E.generateKeyPair(), E.generateKeyPair()]);
      add({ label: "Keys", status: "info", detail: `principal ${E.fingerprint(principal.publicKey)} · ops ${E.fingerprint(ops.publicKey)} · research ${E.fingerprint(worker.publicKey)} — generated in this browser only.` });

      const rootCaps: ExecutionCaps = {
        resource: RES, limit, perAction,
        actions: [f.action.trim().toLowerCase()], counterparties: [`api:${f.counterparty.trim().replace(/^api:/i, "").toLowerCase()}`],
        purposes: [f.purpose.trim().toLowerCase()], notAfter: new Date(Date.now() + 3600_000).toISOString(), splits: 2,
      };
      const rootChain = await sealAuthority(principal, { publicKey: ops.publicKey, label: "ops-agent" }, rootCaps, { client: f.client, project: f.project });
      add({ label: "Root budget sealed", status: "ok", detail: `principal ${E.fingerprint(principal.publicKey)} → ops-agent: ${limit} api_calls, max ${perAction} per action.` });

      const reg = await post<{ authority?: { id: string }; error?: string }>("/api/execution/authorities", { chain: rootChain });
      if (!reg.ok) throw new Error(reg.json.error ?? "The gateway refused the root authority.");
      const rootId = rootChain[0]!.body.id;
      add({ label: "Root registered", status: "ok", detail: `authority ${rootId}` });

      const workerChain: AuthorityChain = await splitAuthority(rootChain, ops, { publicKey: worker.publicKey, label: "research-agent" },
        { ...rootCaps, limit, perAction, purposes: [f.purpose.trim().toLowerCase()], splits: 0 });
      add({ label: "Delegation narrowed", status: "ok", detail: `ops-agent → research-agent: same resource, max ${perAction} per action, purpose "${f.purpose.trim().toLowerCase()}", no further splits.` });

      const ann = await post<{ ids?: string[]; error?: string }>("/api/execution/authorities/announce", { chain: workerChain });
      if (!ann.ok) throw new Error(ann.json.error ?? "The gateway refused the delegation.");
      add({ label: "Delegation announced", status: "ok", detail: `${ann.json.ids?.length ?? 2} blocks known to the gateway.` });

      const signed = await createSignedIntent(workerChain, worker, {
        client: f.client, project: f.project, resource: RES, action: f.action.trim().toLowerCase(),
        counterparty: { type: "api", id: f.counterparty.trim().replace(/^api:/i, "") }, maxAmount,
        purpose: f.purpose.trim().toLowerCase(), scope: f.purpose.trim().toLowerCase(), requiredCapability: f.capability.trim().toLowerCase(),
      });
      const sub = await post<{ status: string; permit: SignedPermit | null; reasons: Array<{ code: string; detail: string }>; attempt?: { id: string; executionRef: string } | null; error?: string }>("/api/execution/intents", { signed });
      if (!sub.json.status) throw new Error(sub.json.error ?? "The gateway did not answer.");
      if (sub.json.status !== "PERMIT_ISSUED" || !sub.json.permit) {
        add({ label: `Intent: ${sub.json.status}`, status: "deny", detail: sub.json.reasons?.map((r) => `${r.code}: ${r.detail}`).join(" · ") ?? sub.json.status });
        return;
      }
      add({ label: "Intent authorized · permit issued", status: "ok", detail: `reserved ${maxAmount} api_calls at every ancestor; permit ${sub.json.permit.permit.permitId} names adapter "${sub.json.permit.permit.adapter}" and expires ${sub.json.permit.permit.expiresAt}.` });

      const exec = await post<{ ok: boolean; status: string; receipt: ExecutionReceipt | null; reasons: Array<{ code: string; detail: string }>; error?: string }>("/api/execution/permits/execute", { permit: sub.json.permit, adapter: "local" });
      if (!exec.json.status) throw new Error(exec.json.error ?? "The gateway did not answer.");
      const ev = exec.json.receipt?.evidence;
      add({
        label: `Execution: ${exec.json.status}`, status: exec.json.ok ? "ok" : "deny",
        detail: exec.json.ok
          ? `local simulation paid ${ev?.actualCost?.amount ?? "?"} ${ev?.actualCost?.resource?.kind === "resource" ? ev.actualCost.resource.unit : "units"} of the reserved ${maxAmount}; the rest was released. No external effect occurred.`
          : exec.json.reasons?.map((r) => `${r.code}: ${r.detail}`).join(" · "),
      });

      const read = await E.signRead(principal, "treasury", rootId);
      const status = await post<{ blocks?: Array<{ holderLabel: string; caps: { limit: string }; availableUnits: string }>; error?: string }>(`/api/execution/authorities/${rootId}/status`, { signed: read });
      const remaining = status.ok && status.json.blocks
        ? status.json.blocks.map((b) => ({ label: b.holderLabel, limit: b.caps.limit, available: b.availableUnits }))
        : [];
      if (remaining.length) add({ label: "Budget after execution", status: "info", detail: remaining.map((r) => `${r.label}: ${r.available}/${r.limit} available`).join(" · ") });
      setOutcome({ receipt: exec.json.receipt ?? null, remaining });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mt-8 grid gap-8">
      <form onSubmit={run} className="grid gap-4 border border-ink p-5">
        <div className="label">Client-scoped budget · simulation only</div>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="grid gap-1 text-sm">Client<input className="border border-ink bg-transparent px-2 py-1" value={f.client} onChange={set("client")} /></label>
          <label className="grid gap-1 text-sm">Project<input className="border border-ink bg-transparent px-2 py-1" value={f.project} onChange={set("project")} /></label>
          <label className="grid gap-1 text-sm">Resource limit (api_calls)<input className="border border-ink bg-transparent px-2 py-1" value={f.limit} onChange={set("limit")} inputMode="numeric" /></label>
          <label className="grid gap-1 text-sm">Per-action cap<input className="border border-ink bg-transparent px-2 py-1" value={f.perAction} onChange={set("perAction")} inputMode="numeric" /></label>
          <label className="grid gap-1 text-sm">This request&apos;s maximum<input className="border border-ink bg-transparent px-2 py-1" value={f.maxAmount} onChange={set("maxAmount")} inputMode="numeric" /></label>
          <label className="grid gap-1 text-sm">Action<input className="border border-ink bg-transparent px-2 py-1" value={f.action} onChange={set("action")} /></label>
          <label className="grid gap-1 text-sm">Counterparty (api:id)<input className="border border-ink bg-transparent px-2 py-1" value={f.counterparty} onChange={set("counterparty")} /></label>
          <label className="grid gap-1 text-sm">Purpose / scope<input className="border border-ink bg-transparent px-2 py-1" value={f.purpose} onChange={set("purpose")} /></label>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" disabled={busy} className="border border-ink bg-ink px-4 py-2 text-sm text-sheet disabled:opacity-50">{busy ? "Running the simulated flow…" : "Run the simulated flow"}</button>
          <span className="text-xs text-ink-2">Deterministic local executor · no PayPal · no money moves · keys stay in this tab.</span>
        </div>
        {err && <p role="alert" className="text-sm text-red">{err}</p>}
      </form>

      {steps.length > 0 && (
        <ol className="grid gap-2">
          {steps.map((s, i) => (
            <li key={i} className="grid gap-0.5 border-l-2 pl-3" style={{ borderColor: s.status === "deny" ? "#b00020" : s.status === "ok" ? "#111" : "#999" }}>
              <span className="text-sm font-medium">{s.label}</span>
              {s.detail && <span className="text-sm text-ink-2">{s.detail}</span>}
            </li>
          ))}
        </ol>
      )}

      {outcome && (
        <div className="grid gap-4">
          {outcome.remaining.length > 0 && (
            <div className="border border-ink p-4">
              <div className="label">Remaining budget across the hierarchy</div>
              <ul className="mt-2 grid gap-1 text-sm">
                {outcome.remaining.map((r) => <li key={r.label}>{r.label}: <strong>{r.available}</strong> of {r.limit} available</li>)}
              </ul>
            </div>
          )}
          {outcome.receipt && (
            <div className="border border-ink p-4">
              <div className="label">Signed execution receipt</div>
              <dl className="mt-2 grid gap-1 text-sm sm:grid-cols-[10rem_1fr]">
                <dt className="text-ink-2">Outcome</dt><dd>{outcome.receipt.outcome.state} — {outcome.receipt.outcome.meaning}</dd>
                <dt className="text-ink-2">Reserved maximum</dt><dd>{outcome.receipt.maxAmount} {outcome.receipt.resource.kind === "resource" ? outcome.receipt.resource.unit : outcome.receipt.resource.assetId}</dd>
                <dt className="text-ink-2">Actual cost</dt><dd>{outcome.receipt.evidence?.actualCost?.amount ?? "—"} (simulation evidence)</dd>
                <dt className="text-ink-2">Adapter ref</dt><dd>{outcome.receipt.evidence?.providerRef ?? "—"}</dd>
                <dt className="text-ink-2">Authority chain</dt><dd>{outcome.receipt.authority.chain.map((c) => c.holderLabel).join(" → ")}</dd>
                <dt className="text-ink-2">Permit</dt><dd>{outcome.receipt.permit.permitId} · adapter {outcome.receipt.permit.adapter}</dd>
              </dl>
              <p className="mt-3 text-xs text-ink-2">The receipt is signed by the gateway. Its signature proves authority and record-keeping; the evidence is from the local simulator and proves no external effect.</p>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
