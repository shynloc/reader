import { query } from "./db";
import type { Digest, DigestItem, Topic } from "./types";

export async function listTopics(enabledOnly = true): Promise<Topic[]> {
  const res = await query<Topic>(
    enabledOnly
      ? `SELECT * FROM topics WHERE enabled = TRUE AND deleted_at IS NULL ORDER BY sort_order, id`
      : `SELECT * FROM topics WHERE deleted_at IS NULL ORDER BY sort_order, id`
  );
  return res.rows;
}

export async function getTopicBySlug(slug: string,includeArchived=false): Promise<Topic | null> {
  const res = await query<Topic>(
    `SELECT * FROM topics WHERE slug = $1 ${includeArchived?'':'AND deleted_at IS NULL'}`,
    [slug]
  );
  return res.rows[0] || null;
}

export async function getDigest(
  topicId: number,
  digestDate: string
): Promise<Digest | null> {
  const res = await query<Digest>(
    `SELECT * FROM digests WHERE topic_id = $1 AND digest_date = $2`,
    [topicId, digestDate]
  );
  return res.rows[0] || null;
}

export async function getDigestItems(digestId: number): Promise<DigestItem[]> {
  const res = await query<DigestItem>(
    `SELECT * FROM digest_items WHERE digest_id = $1 ORDER BY sort_order, id`,
    [digestId]
  );
  return res.rows;
}

export async function getLatestDigestDate(topicId?: number): Promise<string | null> {
  if (topicId) {
    const res = await query<{ digest_date: string }>(
      `SELECT digest_date::text FROM digests WHERE topic_id = $1 AND status = 'ready' ORDER BY digest_date DESC LIMIT 1`,
      [topicId]
    );
    return res.rows[0]?.digest_date ?? null;
  }
  const res = await query<{ digest_date: string }>(
    `SELECT digest_date::text FROM digests WHERE status = 'ready' ORDER BY digest_date DESC LIMIT 1`
  );
  return res.rows[0]?.digest_date ?? null;
}

export async function listDigestDates(limit = 30, before?: string): Promise<string[]> {
  const maximum = Math.min(3661, Math.max(1, Math.trunc(limit) || 30));
  const res = await query<{ digest_date: string }>(
    `SELECT DISTINCT digest_date::text AS digest_date FROM digests WHERE status = 'ready' AND ($2::date IS NULL OR digest_date < $2::date) ORDER BY digest_date DESC LIMIT $1`,
    [maximum, before || null]
  );
  return res.rows.map((r) => r.digest_date);
}

export async function loadDigestBundle(topicSlug: string, digestDate: string) {
  const topic = await getTopicBySlug(topicSlug,true);
  if (!topic) return null;
  const digest = await getDigest(topic.id, digestDate);
  if (!digest) return { topic, digest: null, items: [] as DigestItem[] };
  const items = await getDigestItems(digest.id);
  return { topic, digest, items };
}

export type MustReadItem = DigestItem & {
  topic_name: string;
  topic_slug: string;
  digest_date: string;
};

/** Cross-topic top picks for a business date (hot first, then score). */
export async function getMustReadForDate(
  digestDate: string,
  limit = 5
): Promise<MustReadItem[]> {
  const res = await query<MustReadItem>(
    `SELECT i.*,
            t.name AS topic_name,
            t.slug AS topic_slug,
            d.digest_date::text AS digest_date
     FROM digest_items i
     JOIN digests d ON d.id = i.digest_id
     JOIN topics t ON t.id = d.topic_id
     WHERE d.digest_date = $1::date
       AND d.status = 'ready'
       AND t.enabled = TRUE
     ORDER BY
       CASE WHEN i.item_group = 'hot' THEN 0 ELSE 1 END,
       i.score DESC,
       i.sort_order ASC,
       i.id ASC
     LIMIT $2`,
    [digestDate, limit]
  );
  return res.rows;
}

export async function getPublicStatus() {
  const { shanghaiDate } = await import("./dates");
  const today = shanghaiDate();

  const topics = await query<{
    id: number;
    name: string;
    slug: string;
    enabled: boolean;
  }>(
    `SELECT id, name, slug, enabled FROM topics WHERE deleted_at IS NULL ORDER BY sort_order, id`
  );

  const latest = await query<{
    topic_id: number;
    digest_date: string;
    status: string;
    generated_at: string;
    headline: string;
    item_count: string;
  }>(
    `SELECT d.topic_id,
            d.digest_date::text AS digest_date,
            d.status,
            d.generated_at::text AS generated_at,
            d.headline,
            (SELECT COUNT(*)::text FROM digest_items i WHERE i.digest_id = d.id) AS item_count
     FROM digests d
     INNER JOIN (
       SELECT topic_id, MAX(digest_date) AS max_date
       FROM digests
       GROUP BY topic_id
     ) m ON m.topic_id = d.topic_id AND m.max_date = d.digest_date`
  );

  let runs: Array<{
    status: string;
    started_at: string;
    finished_at: string | null;
    message: string;
  }> = [];
  try {
    const runRes = await query<{
      status: string;
      started_at: string;
      finished_at: string | null;
      message: string;
    }>(
      `SELECT status, started_at::text, finished_at::text
       FROM generation_runs ORDER BY started_at DESC LIMIT 5`
    );
    runs = runRes.rows.map(row=>({status:['running','ok','failed','success','completed','ready','paused','blocked','cancelled'].includes(row.status)?row.status:'unknown',started_at:row.started_at,finished_at:row.finished_at,message:''}));
  } catch {
    runs = [];
  }

  const byTopic = latest.rows.reduce<Record<number, (typeof latest.rows)[0]>>(
    (acc, row) => {
      acc[row.topic_id] = row;
      return acc;
    },
    {}
  );

  const topicStatus = topics.rows.map((t) => {
    const d = byTopic[t.id];
    return {
      id: t.id,
      name: t.name,
      slug: t.slug,
      enabled: t.enabled,
      latest_date: d?.digest_date ?? null,
      latest_status: d?.status ?? null,
      latest_generated_at: d?.generated_at ?? null,
      latest_headline: d?.headline ?? null,
      latest_item_count: d ? Number(d.item_count) : 0,
      has_today: d?.digest_date === today && d?.status === "ready",
    };
  });

  const anyToday = topicStatus.some((t) => t.enabled && t.has_today);
  const lastReady = latest.rows
    .filter((r) => r.status === "ready")
    .sort((a, b) => (a.generated_at < b.generated_at ? 1 : -1))[0];

  const { schedulerHealth } = await import("./schedulerMeta");
  const sched = schedulerHealth();

  return {
    timezone: "Asia/Shanghai",
    today,
    any_today_ready: anyToday,
    last_ready_at: lastReady?.generated_at ?? null,
    topics: topicStatus,
    recent_runs: runs,
    scheduler: sched,
  };
}
