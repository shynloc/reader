import { createHash } from "crypto";
import { query } from "./db";
import {publicAnalyticsPath,analyticsReferrerOrigin} from './public-analytics';
import {requireOwner} from './workbench/auth';
import type {Actor} from './workbench/types';

export function hashIp(ip: string): string {
  const salt = process.env.ADMIN_TOKEN || "reader";
  return createHash("sha256").update(`${salt}|${ip}`).digest("hex").slice(0, 32);
}

export function hostFromReferrer(ref: string): string {
  if (!ref) return "(direct)";
  try {
    const u = new URL(ref);
    return u.hostname || "(direct)";
  } catch {
    return "(invalid)";
  }
}

export async function recordPageView(input: {
  session_id: string;
  path: string;
  referrer: string;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  user_agent: string;
  ip_hash: string;
}) {
  const path = publicAnalyticsPath(input.path || '/');if(!path)return {recorded:false};
  const referrer = analyticsReferrerOrigin(input.referrer);
  const host = hostFromReferrer(referrer);
  await query(
    `INSERT INTO page_views
      (session_id, path, referrer, referrer_host, utm_source, utm_medium, utm_campaign, user_agent, ip_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      (input.session_id || "").slice(0, 64),
      path,
      referrer,
      host.slice(0, 200),
      (input.utm_source || "").slice(0, 100),
      (input.utm_medium || "").slice(0, 100),
      (input.utm_campaign || "").slice(0, 100),
      (input.user_agent || "").slice(0, 400),
      input.ip_hash.slice(0, 64),
    ]
  );
  return {recorded:true};
}

export async function recordDwell(input: {
  session_id: string;
  path: string;
  duration_ms: number;
}) {
  const duration = Math.max(0, Math.min(Number(input.duration_ms) || 0, 30 * 60 * 1000));
  const path=publicAnalyticsPath(input.path||'/');
  if (duration < 1000||!path) return {recorded:false};
  await query(
    `INSERT INTO page_dwells (session_id, path, duration_ms) VALUES ($1,$2,$3)`,
    [
      (input.session_id || "").slice(0, 64),
      path,
      Math.round(duration),
    ]
  );
  return {recorded:true};
}

export async function getAnalyticsSummary(actor:Actor,days = 7) {
  requireOwner(actor);
  const windowDays=Number.isFinite(days)?Math.max(1,Math.min(Math.trunc(days),90)):7;
  const since = `NOW() - INTERVAL '${windowDays} days'`;

  const totals = await query<{
    views: string;
    sessions: string;
    today_views: string;
  }>(
    `SELECT
       (SELECT COUNT(*)::text FROM page_views) AS views,
       (SELECT COUNT(DISTINCT session_id)::text FROM page_views) AS sessions,
       (SELECT COUNT(*)::text FROM page_views
         WHERE created_at >= date_trunc('day', NOW() AT TIME ZONE 'Asia/Shanghai')
           AT TIME ZONE 'Asia/Shanghai') AS today_views`
  );

  const byPath = await query<{ path: string; c: string }>(
    `SELECT path, COUNT(*)::text AS c FROM page_views
     WHERE created_at >= ${since}
     GROUP BY path ORDER BY COUNT(*) DESC LIMIT 15`
  );

  const byRef = await query<{ referrer_host: string; c: string }>(
    `SELECT referrer_host, COUNT(*)::text AS c FROM page_views
     WHERE created_at >= ${since}
     GROUP BY referrer_host ORDER BY COUNT(*) DESC LIMIT 15`
  );

  const byUtm = await query<{ utm_source: string; c: string }>(
    `SELECT COALESCE(NULLIF(utm_source,''), '(none)') AS utm_source, COUNT(*)::text AS c
     FROM page_views WHERE created_at >= ${since}
     GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT 10`
  );

  const dwell = await query<{
    avg_ms: string;
    p50_ms: string;
    samples: string;
  }>(
    `SELECT
       COALESCE(ROUND(AVG(duration_ms))::text, '0') AS avg_ms,
       COALESCE(ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY duration_ms))::text, '0') AS p50_ms,
       COUNT(*)::text AS samples
     FROM page_dwells WHERE created_at >= ${since} AND duration_ms BETWEEN 1000 AND 1800000`
  );

  const daily = await query<{ day: string; c: string }>(
    `SELECT to_char(created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS day,
            COUNT(*)::text AS c
     FROM page_views
     WHERE created_at >= ${since}
     GROUP BY 1 ORDER BY 1 DESC LIMIT 14`
  );

  const t = totals.rows[0];
  const d = dwell.rows[0];

  return {
    total_views: Number(t?.views || 0),
    total_sessions: Number(t?.sessions || 0),
    today_views: Number(t?.today_views || 0),
    window_days: windowDays,
    top_paths: byPath.rows.map((r) => ({ path: r.path, views: Number(r.c) })),
    top_referrers: byRef.rows.map((r) => ({
      host: r.referrer_host,
      views: Number(r.c),
    })),
    top_utm_sources: byUtm.rows.map((r) => ({
      source: r.utm_source,
      views: Number(r.c),
    })),
    dwell: {
      samples: Number(d?.samples || 0),
      avg_seconds: Math.round(Number(d?.avg_ms || 0) / 1000),
      p50_seconds: Math.round(Number(d?.p50_ms || 0) / 1000),
    },
    daily: daily.rows.map((r) => ({ day: r.day, views: Number(r.c) })),
  };
}

export type SiteAnalyticsSummary=Awaited<ReturnType<typeof getAnalyticsSummary>>;
