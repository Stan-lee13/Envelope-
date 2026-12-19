import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const GET = route("GET /api/accounting/reconciliation", { limit: ["accounting-reconciliation", 60, 600] });
