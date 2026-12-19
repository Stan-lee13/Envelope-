import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Approve or reject an open conversion review proposal. */
export const POST = route("POST /api/conversions/reviews/:id/decide", { limit: ["conversion-review-decide", 60, 3600], sameOrigin: true });
