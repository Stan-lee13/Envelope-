import { route } from "@/lib/api/next";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const POST = route("POST /api/execution/authorities/announce", { limit: ["execution-authority", 120, 600] });
