import Link from "next/link";
import type { Digest, DigestItem, Topic } from "@/lib/types";
import { formatShanghaiDateTime, shiftDate } from "@/lib/dates";
import { ItemCard } from "./ItemCard";
import { DigestTools } from "./DigestTools";
import {dailyReaderHref} from '@/lib/reader-links';

type Props = {
  topic: Topic;
  digest: Digest | null;
  items: DigestItem[];
  date: string;
  topics: Topic[];
};

export function DigestView({ topic, digest, items, date, topics }: Props) {
  const hot = items.filter((i) => i.item_group === "hot");
  const quality = items.filter((i) => i.item_group !== "hot");
  const prev = shiftDate(date, -1);
  const next = shiftDate(date, 1);

  return (
    <>
      {topics.length > 1 && (
        <div className="topic-pills">
          {topics.map((t) => (
            <Link
              key={t.slug}
              className={`nav-tab ${t.slug === topic.slug ? "active" : ""}`}
              href={dailyReaderHref(t.slug,date)}
            >
              {t.name}
            </Link>
          ))}
        </div>
      )}

      <div className="meta-strip">
        DATE: {date} · 主题：{topic.name}
        {digest?.generated_at
          ? ` · 生成于 ${formatShanghaiDateTime(digest.generated_at)} · 覆盖过去约 24h`
          : " · 本日暂无日报"}
      </div>

      <div className="date-nav">
        <Link className="nav-tab" href={dailyReaderHref(topic.slug,prev)}>
          ← 前一日
        </Link>
        <Link className="nav-tab" href={dailyReaderHref(topic.slug)}>
          回到今日
        </Link>
        <Link className="nav-tab" href={dailyReaderHref(topic.slug,next)}>
          后一日 →
        </Link>
      </div>

      {!digest || items.length === 0 ? (
        <div className="paper empty tilt-left">
          <h2>板上还空着</h2>
          <p>这一天的「{topic.name}」剪报尚未生成，或生成失败。</p>
          <p style={{ marginTop: 8 }}>请稍后再来，或翻看历史日期。</p>
        </div>
      ) : (
        <>
          <DigestTools topicSlug={topic.slug} date={date} items={items} />

          <section className="paper tilt-left">
            <div style={{ marginBottom: 10 }}>
              <span className="dymo">EDITOR NOTE</span>
            </div>
            <h1 className="section-title">
              {digest.headline || `${topic.name} · ${date}`}
            </h1>
            <div className="overview">{digest.overview}</div>
          </section>

          {hot.length > 0 && (
            <section>
              <div className="group-head">
                <span className="stamp">热</span>
                <h2>热度榜</h2>
                <span
                  style={{
                    fontFamily: "var(--font-mono)",
                    fontSize: "0.75rem",
                    color: "var(--ink-light)",
                  }}
                >
                  {hot.length} 条
                </span>
              </div>
              {hot.map((item, idx) => (
                <div key={item.id} data-item-id={item.id}>
                  <ItemCard item={item} index={idx} />
                </div>
              ))}
            </section>
          )}

          {quality.length > 0 && (
            <section>
              <div className="group-head">
                <span className="stamp" style={{ transform: "rotate(2deg)" }}>
                  质
                </span>
                <h2>质选</h2>
                <span
                  style={{
                    fontFamily: "var(--font-mono)",
                    fontSize: "0.75rem",
                    color: "var(--ink-light)",
                  }}
                >
                  {quality.length} 条
                </span>
              </div>
              {quality.map((item, idx) => (
                <div key={item.id} data-item-id={item.id}>
                  <ItemCard item={item} index={idx} />
                </div>
              ))}
            </section>
          )}
        </>
      )}
    </>
  );
}
