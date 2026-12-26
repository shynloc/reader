import Link from "next/link";
import type { MustReadItem } from "@/lib/data";
import { heatFromEngagement, engagementParts } from "@/lib/heat";
import {dailyReaderHref} from '@/lib/reader-links';

export function MustRead({ items, date }: { items: MustReadItem[]; date: string }) {
  if (!items.length) return null;

  return (
    <section className="paper tilt-right must-read">
      <div className="item-top" style={{ marginBottom: 8 }}>
        <span className="dymo">MUST READ</span>
        <span className="stamp">必看</span>
        <span
          style={{
            fontFamily: "var(--font-mono)",
            fontSize: "0.72rem",
            color: "var(--ink-light)",
          }}
        >
          {date} · 跨主题精选 {items.length} 条
        </span>
      </div>
      <h2 className="section-title" style={{ fontSize: "1.35rem", marginBottom: 12 }}>
        今日必看
      </h2>
      <ol className="must-read-list">
        {items.map((item, idx) => {
          const heat = heatFromEngagement(item.engagement, item.score);
          const eng = engagementParts(item.engagement).slice(0, 3).join(" · ");
          return (
            <li key={item.id} className="must-read-item">
              <div className="must-read-idx">{idx + 1}</div>
              <div className="must-read-body">
                <div className="item-top" style={{ marginBottom: 4 }}>
                  <span className={`heat-badge heat-${heat.level}`}>热{heat.label}</span>
                  <span className="dymo">{item.topic_name}</span>
                  <span className="dymo">
                    {item.item_group === "hot" ? "HOT" : "PICK"}
                  </span>
                </div>
                <Link
                  className="must-read-title"
                  href={dailyReaderHref(item.topic_slug,date,item.id)}
                >
                  {item.title}
                </Link>
                {item.why_matters && (
                  <p className="must-read-why">{item.why_matters}</p>
                )}
                <div className="item-foot" style={{ marginTop: 6 }}>
                  {eng && <span>{eng}</span>}
                  {item.source_url && (
                    <a href={item.source_url} target="_blank" rel="noopener noreferrer">
                      原文 →
                    </a>
                  )}
                  <Link href={dailyReaderHref(item.topic_slug,date)}>
                    主题报 →
                  </Link>
                </div>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
