import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** The canonical asset registry. Read-only. */
export const GET = route("GET /api/conversions/assets", { limit: ["conversions-assets", 240, 600] });
