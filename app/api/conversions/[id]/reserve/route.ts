import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** Reserve the authorized source amount in the asset journal. */
export const POST = route("POST /api/conversions/:id/reserve", { limit: ["conversion-reserve", 60, 3600], sameOrigin: true });
