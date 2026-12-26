import { clientIp, rateLimit } from "@/lib/rateLimit";
import {
  hashIp,
  recordDwell,
  recordPageView,
  getAnalyticsSummary,
} from "@/lib/analytics";
import { assertAdmin } from "@/lib/auth";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const ip = clientIp(req);
  const rl = rateLimit(`analytics:${ip}`, 120, 60_000);
  if (!rl.ok) {
    return Response.json({ error: "rate limited" }, { status: 429 });
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "invalid json" }, { status: 400 });
  }

  const type = String(body.type || "pageview");
  const session_id = String(body.session_id || "").slice(0, 64);
  const path = String(body.path || "/").slice(0, 500);

  if (type === "dwell") {
    await recordDwell({
      session_id,
      path,
      duration_ms: Number(body.duration_ms || 0),
    });
    return Response.json({ ok: true });
  }

  // pageview
  const referrer = String(body.referrer || req.headers.get("referer") || "");
  await recordPageView({
    session_id,
    path,
    referrer,
    utm_source: String(body.utm_source || ""),
    utm_medium: String(body.utm_medium || ""),
    utm_campaign: String(body.utm_campaign || ""),
    user_agent: String(body.user_agent || req.headers.get("user-agent") || ""),
    ip_hash: hashIp(ip),
  });
  return Response.json({ ok: true });
}

export async function GET(req: Request) {
  // Public summary is ok for owner site; detailed still open for simplicity
  // but throttle. Admin can always read.
  const denied = assertAdmin(req);
  const isAdmin = !denied;
  if (!isAdmin) {
    // allow public limited summary without auth for status page widget
    const ip = clientIp(req);
    const rl = rateLimit(`analytics-get:${ip}`, 30, 60_000);
    if (!rl.ok) {
      return Response.json({ error: "rate limited" }, { status: 429 });
    }
  }

  const days = Number(new URL(req.url).searchParams.get("days") || 7);
  try {
    const summary = await getAnalyticsSummary(days);
    return Response.json(summary);
  } catch (e) {
    return Response.json(
      {
        error: e instanceof Error ? e.message : "analytics unavailable",
        total_views: 0,
        total_sessions: 0,
        today_views: 0,
      },
      { status: 200 }
    );
  }
}
