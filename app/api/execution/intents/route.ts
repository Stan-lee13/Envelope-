import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const POST = route("POST /api/execution/intents", { limit: ["execution-intent", 120, 600] });
