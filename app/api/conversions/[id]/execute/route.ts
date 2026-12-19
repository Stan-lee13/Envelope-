import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Send a reserved conversion to the provider. */
export const POST = route("POST /api/conversions/:id/execute", { limit: ["conversion-execute", 30, 3600], sameOrigin: true });
