import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Propose a two-person release of a stuck conversion's reserve. */
export const POST = route("POST /api/conversions/:id/reviews", { limit: ["conversion-review", 30, 3600], sameOrigin: true });
