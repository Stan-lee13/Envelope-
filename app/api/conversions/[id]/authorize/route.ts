import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Authorize one quoted conversion for the session's organization. */
export const POST = route("POST /api/conversions/:id/authorize", { limit: ["conversion-authorize", 60, 3600], sameOrigin: true });
