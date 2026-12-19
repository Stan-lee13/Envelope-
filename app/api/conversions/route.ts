import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** The caller's organization's conversions, newest records included. */
export const GET = route("GET /api/conversions", { limit: ["conversions-list", 240, 600] });
