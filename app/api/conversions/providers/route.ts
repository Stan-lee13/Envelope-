import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Registered conversion providers, their modes and whether each is actually configured. */
export const GET = route("GET /api/conversions/providers", { limit: ["conversions-providers", 240, 600] });
