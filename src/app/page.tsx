import { SiteHeader } from "@/components/SiteHeader";
import { DigestView } from "@/components/DigestView";
import { StatusStrip } from "@/components/StatusStrip";
import { MustRead } from "@/components/MustRead";
import {
  listTopics,
  loadDigestBundle,
  getLatestDigestDate,
  getPublicStatus,
  getMustReadForDate,
} from "@/lib/data";
import { isValidDate, shanghaiDate } from "@/lib/dates";

export const dynamic = "force-dynamic";

type SearchParams = Promise<{ topic?: string; date?: string }>;

export default async function HomePage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const sp = await searchParams;
  const topics = await listTopics(true);
  const topicSlug = sp.topic || topics[0]?.slug || "ai";
  let date = sp.date && isValidDate(sp.date) ? sp.date : shanghaiDate();

  if (!sp.date) {
    const topic = topics.find((t) => t.slug === topicSlug) || topics[0];
    if (topic) {
      const bundleToday = await loadDigestBundle(topic.slug, date);
      if (!bundleToday?.digest) {
        const latest = await getLatestDigestDate(topic.id);
        if (latest) date = latest;
      }
    }
  }

  const bundle = await loadDigestBundle(topicSlug, date);
  const topic = bundle?.topic || topics[0];
  const status = await getPublicStatus();
  const mustRead = await getMustReadForDate(date, 5);

  return (
    <>
      <SiteHeader active="today" />
      <main>
        <StatusStrip status={status} />
        <MustRead items={mustRead} date={date} />
        {topic ? (
          <DigestView
            topic={topic}
            digest={bundle?.digest || null}
            items={bundle?.items || []}
            date={date}
            topics={topics}
          />
        ) : (
          <div className="paper empty">
            <h2>尚无主题</h2>
            <p>数据库还未初始化主题。</p>
          </div>
        )}
      </main>
      <footer className="footer">
        <p>
          朝夕读报 · 剪贴本日报 ·{" "}
          <a href="https://jintaoblog.com" rel="noreferrer">
            朝夕见闻志
          </a>
        </p>
      </footer>
    </>
  );
}
