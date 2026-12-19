import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Autonomous agent conversion under a signed asset-aware conversion authority. Rate-limited. */
export const POST = route("POST /api/conversions/agent", {
  limit: ["conversion-agent", 30, 3600],
  global: ["conversion-agent", 300, 3600],
});
