import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const POST = route("POST /api/execution/attempts/:id/reconcile", { limit: ["execution-reconcile", 60, 600] });
