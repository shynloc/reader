import { timingSafeEqual } from "crypto";
import { clientIp, rateLimit } from "./rateLimit";

export function assertAdmin(req: Request): Response | null {
  const expected = process.env.ADMIN_TOKEN || "";
  if (!expected) {
    return Response.json({ error: "ADMIN_TOKEN not configured" }, { status: 500 });
  }

  const ip = clientIp(req);
  const rl = rateLimit(`admin:${ip}`, 60, 60_000);
  if (!rl.ok) {
    return Response.json(
      { error: "rate limited", retry_after: rl.retryAfterSec },
      {
        status: 429,
        headers: { "Retry-After": String(rl.retryAfterSec) },
      }
    );
  }

  const header = req.headers.get("authorization") || "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const alt = req.headers.get("x-admin-token") || "";
  const provided = bearer || alt;

  if (!provided || !safeEqual(provided, expected)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  return null;
}

function safeEqual(a: string, b: string) {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
