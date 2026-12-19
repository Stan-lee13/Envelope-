import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Explicit provider read-back. Rate-limited because it contacts the provider. */
export const POST = route("POST /api/conversions/:id/readback", { limit: ["conversion-readback", 30, 3600], sameOrigin: true });
