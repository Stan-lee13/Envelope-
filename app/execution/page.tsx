import type { Metadata } from "next";
import { ModeBanner } from "@/components/mode-banner";
import { SiteHeader } from "@/components/site-header";
import { ExecutionFlow } from "./execution-flow";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Execution guard" };

export default function ExecutionPage() {
  return (
    <>
      <ModeBanner />
      <SiteHeader />
      <main id="main" className="mx-auto max-w-4xl px-5 pb-20 pt-4">
        <p className="label">Provider-neutral · no PayPal, no funds</p>
        <h1 className="display mt-3 text-[clamp(2.2rem,5vw,3.4rem)]">Execution guard</h1>
        <p className="mt-4 max-w-2xl text-ink-2">
          A client-scoped agent budget, split into a narrower delegation, then one bounded execution request.
          Envelope checks the signed authority, reserves the maximum against every ancestor, and issues a
          single-use permit. A deterministic local executor is the only adapter here: it is a simulation and
          moves no money. No PayPal account or payment provider is involved.
        </p>
        <ExecutionFlow />
      </main>
    </>
  );
}
