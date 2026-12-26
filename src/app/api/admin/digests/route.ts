import { assertAdmin } from "@/lib/auth";
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
import { query, withTransaction } from "@/lib/db";
import { isValidDate } from "@/lib/dates";
import { notifyDigestCreated } from "@/lib/notify";
import type { UpsertDigestPayload } from "@/lib/types";

export const dynamic = "force-dynamic";
export const POST=withLocalFreezeHttp(handlePOST);

async function handlePOST(req: Request) {
  const denied = assertAdmin(req);
  if (denied) return denied;

  let body: UpsertDigestPayload & { notify?: boolean; create_only?: boolean };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "invalid json" }, { status: 400 });
  }

  const topicSlug = String(body.topic_slug || "").trim();
  const digestDate = String(body.digest_date || "").trim();
  const headline = String(body.headline || "").trim();
  const overview = String(body.overview || "").trim();
  const status = String(body.status || "ready");
  const meta = body.meta || {};
  const items = Array.isArray(body.items) ? body.items : [];
  const wantNotify = body.notify !== false && status === "ready";

  if (!topicSlug || !isValidDate(digestDate)) {
    return Response.json(
      { error: "topic_slug and valid digest_date (YYYY-MM-DD) required" },
      { status: 400 }
    );
  }
  if (!items.length) {
    return Response.json({ error: "items required" }, { status: 400 });
  }

  const topicRes = await query(`SELECT * FROM topics WHERE slug = $1 AND deleted_at IS NULL`, [
    topicSlug,
  ]);
  const topic = topicRes.rows[0];
  if (!topic) {
    return Response.json({ error: "topic not found" }, { status: 404 });
  }

  // Normalize rows first
  const rows = items
    .map((it, i) => {
      const title = String(it.title || "").trim();
      if (!title) return null;
      return {
        kind: String(it.kind || "other"),
        item_group: String(it.item_group || "quality"),
        title,
        summary: String(it.summary || ""),
        why_matters: String(it.why_matters || ""),
        source_url: String(it.source_url || ""),
        author: String(it.author || ""),
        published_at: it.published_at || null,
        engagement: it.engagement || {},
        score: Number(it.score ?? 0),
        original_excerpt: String(it.original_excerpt || ""),
        sort_order: Number(it.sort_order ?? i),
      };
    })
    .filter(Boolean) as Array<{
    kind: string;
    item_group: string;
    title: string;
    summary: string;
    why_matters: string;
    source_url: string;
    author: string;
    published_at: string | null;
    engagement: Record<string, unknown>;
    score: number;
    original_excerpt: string;
    sort_order: number;
  }>;

  if (!rows.length) {
    return Response.json({ error: "no valid items" }, { status: 400 });
  }

  const result = await withTransaction(async (client) => {
    // Serialize all writers using this endpoint against theme changes and each
    // other before checking eligibility; a preflight GET cannot prevent races.
    const lockedTopic = await client.query<{enabled:boolean;deleted_at:Date|null;collection_interval_days:number}>(
      body.create_only === true
        ? 'SELECT enabled,deleted_at,collection_interval_days FROM topics WHERE id=$1 FOR UPDATE'
        : 'SELECT enabled,deleted_at FROM topics WHERE id=$1 FOR UPDATE', [topic.id]
    );
    if (!lockedTopic.rows[0]) return null;
    if (body.create_only === true) {
      const theme = lockedTopic.rows[0];
      if (!theme.enabled || theme.deleted_at || !Number.isInteger(theme.collection_interval_days) || theme.collection_interval_days < 1 || theme.collection_interval_days > 365) return null;
      const eligible = await client.query<{eligible:boolean}>(`SELECT
        $2::date = (NOW() AT TIME ZONE 'Asia/Shanghai')::date AND NOT EXISTS (
          SELECT 1 FROM digests d WHERE d.topic_id=$1 AND d.status='ready'
          AND d.digest_date BETWEEN '0100-01-01'::date AND $2::date
          AND d.digest_date + $3::int > $2::date
          AND EXISTS (SELECT 1 FROM digest_items i WHERE i.digest_id=d.id AND BTRIM(i.title)<>'')
        ) AS eligible`, [topic.id, digestDate, theme.collection_interval_days]);
      if (eligible.rows[0]?.eligible !== true) return null;
    }
    const prev = await client.query<{ id: number; notified_at: string | null }>(
      `SELECT id, notified_at FROM digests WHERE topic_id = $1 AND digest_date = $2::date`,
      [topic.id, digestDate]
    );
    const wasNotified = Boolean(prev.rows[0]?.notified_at);

    const insert = `INSERT INTO digests (topic_id, digest_date, headline, overview, status, generated_at, meta)
       VALUES ($1, $2::date, $3, $4, $5, NOW(), $6::jsonb)
       ON CONFLICT (topic_id, digest_date) `;
    // The scheduler must never replace an existing daily digest: its earlier
    // collection-plan read cannot prevent another writer winning this race.
    const conflict = body.create_only === true ? 'DO NOTHING' : `DO UPDATE SET
         headline = EXCLUDED.headline,
         overview = EXCLUDED.overview,
         status = EXCLUDED.status,
         generated_at = NOW(),
         meta = EXCLUDED.meta`;
    const digRes = await client.query<{ id: number; notified_at: string | null }>(
      insert + conflict + ' RETURNING id, notified_at',
      [topic.id, digestDate, headline, overview, status, JSON.stringify(meta)]
    );
    if (!digRes.rows[0]) return null;
    const digestId = digRes.rows[0].id;

    await client.query(`DELETE FROM digest_items WHERE digest_id = $1`, [digestId]);

    // batch insert via unnest
    await client.query(
      `INSERT INTO digest_items
        (digest_id, kind, item_group, title, summary, why_matters, source_url, author,
         published_at, engagement, score, original_excerpt, sort_order)
       SELECT
         $1::int,
         t.kind,
         t.item_group,
         t.title,
         t.summary,
         t.why_matters,
         t.source_url,
         t.author,
         t.published_at,
         t.engagement::jsonb,
         t.score,
         t.original_excerpt,
         t.sort_order
       FROM unnest(
         $2::text[],
         $3::text[],
         $4::text[],
         $5::text[],
         $6::text[],
         $7::text[],
         $8::text[],
         $9::timestamptz[],
         $10::text[],
         $11::float8[],
         $12::text[],
         $13::int[]
       ) AS t(
         kind, item_group, title, summary, why_matters, source_url, author,
         published_at, engagement, score, original_excerpt, sort_order
       )`,
      [
        digestId,
        rows.map((r) => r.kind),
        rows.map((r) => r.item_group),
        rows.map((r) => r.title),
        rows.map((r) => r.summary),
        rows.map((r) => r.why_matters),
        rows.map((r) => r.source_url),
        rows.map((r) => r.author),
        rows.map((r) => r.published_at),
        rows.map((r) => JSON.stringify(r.engagement)),
        rows.map((r) => r.score),
        rows.map((r) => r.original_excerpt),
        rows.map((r) => r.sort_order),
      ]
    );

    const itemsRes = await client.query(
      `SELECT * FROM digest_items WHERE digest_id = $1 ORDER BY sort_order, id`,
      [digestId]
    );

    return {
      digestId,
      wasNotified,
      notified_at: digRes.rows[0].notified_at,
      savedItems: itemsRes.rows,
    };
  });

  if (!result) return Response.json({ error: 'digest exists or theme is not eligible' }, { status: 409 });

  let notify: unknown = null;
  const shouldNotify = wantNotify && !result.wasNotified;
  if (shouldNotify) {
    const digFull = await query(`SELECT * FROM digests WHERE id = $1`, [result.digestId]);
    // fire-and-wait briefly but mark notified only on attempt
    notify = await notifyDigestCreated({
      topic: topic as never,
      digest: digFull.rows[0] as never,
      items: result.savedItems as never,
      date: digestDate,
    });
    const anyOk =
      Array.isArray(notify) &&
      (notify as Array<{ ok: boolean }>).some((n) => n.ok);
    // Mark notified even if no channels configured (avoid re-spam on empty config re-write)
    // Only mark if channels succeeded OR no channels configured at all
    const noChannels =
      !process.env.NOTIFY_WEBHOOK_URL?.trim() &&
      !(process.env.SMTP_HOST?.trim() && process.env.NOTIFY_EMAIL_TO?.trim());
    if (anyOk || noChannels) {
      await query(`UPDATE digests SET notified_at = NOW() WHERE id = $1`, [
        result.digestId,
      ]);
    }
  }

  return Response.json({
    ok: true,
    digest_id: result.digestId,
    topic_slug: topicSlug,
    digest_date: digestDate,
    item_count: result.savedItems.length,
    notified: shouldNotify,
    skipped_notify_already_sent: wantNotify && result.wasNotified,
    notify,
  });
}
