import { query } from "@/lib/db";
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
import {dailyReaderHref} from '@/lib/reader-links';

export const dynamic = "force-dynamic";
export const GET=withLocalFreezeHttp(handleGET);

function escapeXml(s: string) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function handleGET() {
  const base = process.env.APP_URL || "https://reader.jintao.co.uk";

  // One query: latest ready digest per enabled topic + first 8 item titles
  const digests = await query<{
    topic_name: string;
    topic_slug: string;
    digest_date: string;
    headline: string;
    overview: string;
    generated_at: string;
    digest_id: number;
  }>(
    `SELECT t.name AS topic_name, t.slug AS topic_slug,
            d.digest_date::text, d.headline, d.overview,
            d.generated_at::text, d.id AS digest_id
     FROM digests d
     JOIN topics t ON t.id = d.topic_id
     INNER JOIN (
       SELECT topic_id, MAX(digest_date) AS max_date
       FROM digests WHERE status = 'ready'
       GROUP BY topic_id
     ) m ON m.topic_id = d.topic_id AND m.max_date = d.digest_date
     WHERE d.status = 'ready' AND t.enabled = TRUE AND t.deleted_at IS NULL
     ORDER BY t.sort_order, t.id`
  );

  const items: string[] = [];
  for (const d of digests.rows) {
    const titles = await query<{ title: string; item_group: string }>(
      `SELECT title, item_group FROM digest_items
       WHERE digest_id = $1 ORDER BY sort_order, id LIMIT 8`,
      [d.digest_id]
    );
    const link = base.replace(/\/$/,'')+dailyReaderHref(d.topic_slug,d.digest_date);
    const title = `${d.topic_name} · ${d.digest_date} · ${d.headline || "日报"}`;
    const descParts = [
      d.overview || "",
      "",
      ...titles.rows.map((it, i) => `${i + 1}. [${it.item_group}] ${it.title}`),
    ];
    items.push(`  <item>
    <title>${escapeXml(title)}</title>
    <link>${escapeXml(link)}</link>
    <guid isPermaLink="true">${escapeXml(link)}</guid>
    <pubDate>${new Date(d.generated_at).toUTCString()}</pubDate>
    <description>${escapeXml(descParts.join("\n"))}</description>
  </item>`);
  }

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
<channel>
  <title>朝夕读报</title>
  <link>${escapeXml(base.replace(/\/$/,'')+'/daily')}</link>
  <description>多主题 AI 情报日报 · 热度与质选</description>
  <language>zh-CN</language>
  <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
${items.join("\n")}
</channel>
</rss>
`;

  return new Response(xml, {
    headers: {
      "Content-Type": "application/rss+xml; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
}
