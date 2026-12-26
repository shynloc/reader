import { clientIp, rateLimit } from "@/lib/rateLimit";
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
import {
  hashIp,
  recordDwell,
  recordPageView,
  getAnalyticsSummary,
} from "@/lib/analytics";
import {requireActor,requireOwner} from '@/lib/workbench/auth';
import {errorResponse} from '@/lib/workbench/errors';

export const dynamic = "force-dynamic";
export const POST=withLocalFreezeHttp(handlePOST);
export const GET=withLocalFreezeHttp(handleGET);

async function handlePOST(req: Request) {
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
    const result=await recordDwell({
      session_id,
      path,
      duration_ms: Number(body.duration_ms || 0),
    });
    return Response.json({ ok: true,recorded:result.recorded });
  }

  // pageview
  const referrer = String(body.referrer || req.headers.get("referer") || "");
  const result=await recordPageView({
    session_id,
    path,
    referrer,
    utm_source: String(body.utm_source || ""),
    utm_medium: String(body.utm_medium || ""),
    utm_campaign: String(body.utm_campaign || ""),
    user_agent: String(body.user_agent || req.headers.get("user-agent") || ""),
    ip_hash: hashIp(ip),
  });
  return Response.json({ ok: true,recorded:result.recorded });
}

async function handleGET(req: Request) {
  try {
    const actor=await requireActor(req);requireOwner(actor);
    const days = Number(new URL(req.url).searchParams.get('days')||7);
    return Response.json(await getAnalyticsSummary(actor,days),{headers:{'Cache-Control':'private, no-store'}});
  } catch(error){return errorResponse(error);}
}
