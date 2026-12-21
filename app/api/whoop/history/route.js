import { NextResponse } from "next/server";
import { getWhoopHistory, HISTORY_DEFAULT_DAYS, HISTORY_MAX_DAYS } from "@/lib/whoop";

// Read-only daily WHOOP history: GET /api/whoop/history?days=30 (1 to 90).
export async function GET(request) {
  const requested = Number.parseInt(new URL(request.url).searchParams.get("days") ?? "", 10);
  const days = Number.isFinite(requested)
    ? Math.min(Math.max(requested, 1), HISTORY_MAX_DAYS)
    : HISTORY_DEFAULT_DAYS;
  try {
    const history = await getWhoopHistory(days);
    if (!history) return NextResponse.json({ error: "WHOOP data unavailable" }, { status: 503 });
    return NextResponse.json({ requested_days: days, ...history }, {
      headers: { "Cache-Control": "public, s-maxage=600, stale-while-revalidate=300" },
    });
  } catch (error) {
    console.error("WHOOP history unavailable:", error.message);
    return NextResponse.json({ error: "WHOOP data unavailable" }, { status: 503 });
  }
}
