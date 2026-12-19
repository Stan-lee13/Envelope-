import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Conversion exception reviews for the caller's organization. */
export const GET = route("GET /api/conversions/reviews", { limit: ["conversions-list", 240, 600] });
