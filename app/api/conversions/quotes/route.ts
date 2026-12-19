import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Ask a provider for a quote. This stores a QUOTED conversion; it moves no money. */
export const POST = route("POST /api/conversions/quotes", { limit: ["conversion-quote", 30, 3600], global: ["conversion-quote", 300, 3600] });
