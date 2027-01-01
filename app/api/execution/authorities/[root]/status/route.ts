import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const POST = route("POST /api/execution/authorities/:root/status", { limit: ["execution-status", 120, 600] });
