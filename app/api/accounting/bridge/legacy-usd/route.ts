import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const POST = route("POST /api/accounting/bridge/legacy-usd", { limit: ["accounting-legacy-bridge", 20, 600] });
