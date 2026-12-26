"use client";

import { useEffect, useState } from "react";
import type { DigestItem } from "@/lib/types";
import { formatShanghaiDateTime } from "@/lib/dates";
import { getReadIds, getStarIds, toggleRead, toggleStar } from "@/lib/readerStorage";
import { engagementParts, heatFromEngagement } from "@/lib/heat";
import {useReaderItemAnchorId} from './LegacyReaderAnchor';

function authorHref(author: string, kind: string, sourceUrl: string) {
  const handle = author.replace(/^@/, "").trim();
  if (!handle) return null;
  if (kind === "tweet" || sourceUrl.includes("x.com") || sourceUrl.includes("twitter.com")) {
    return `https://x.com/${encodeURIComponent(handle)}`;
  }
  if (sourceUrl.startsWith("http")) {
    try {
      return new URL(sourceUrl).origin;
    } catch {
      return null;
    }
  }
  return null;
}

export function ItemCard({ item, index }: { item: DigestItem; index: number }) {
  const anchorId=useReaderItemAnchorId(item.id);
  const isHot = item.item_group === "hot";
  const engParts = engagementParts(item.engagement || {});
  const heat = heatFromEngagement(item.engagement || {}, item.score);
  const [read, setRead] = useState(false);
  const [star, setStar] = useState(false);
  const aHref = item.author
    ? authorHref(item.author, item.kind, item.source_url)
    : null;

  useEffect(() => {
    setRead(getReadIds().has(item.id));
    setStar(getStarIds().has(item.id));
  }, [item.id]);

  return (
    <article
      id={anchorId}
      className={`item-card ${read ? "is-read" : ""} ${star ? "is-star" : ""}`}
    >
      <div className="item-top">
        <span className="dymo">{isHot ? "HOT" : "PICK"}</span>
        <span className="dymo">{item.kind || "other"}</span>
        <span className={`heat-badge heat-${heat.level}`} title="互动热度">
          热{heat.label}
        </span>
        {item.score > 0 && (
          <span className="score-chip" title="编辑分">
            ★ {Math.round(item.score)}
          </span>
        )}
        <span
          style={{
            fontFamily: "var(--font-mono)",
            fontSize: "0.72rem",
            color: "var(--ink-light)",
          }}
        >
          #{index + 1}
        </span>
        {star && <span className="dymo">★</span>}
        {read && <span className="dymo">READ</span>}
      </div>

      {heat.rank >= 2 && (
        <div className="heat-bar" aria-hidden>
          <div
            className={`heat-bar-fill heat-${heat.level}`}
            style={{ width: `${Math.min(100, 25 * heat.rank)}%` }}
          />
        </div>
      )}

      <h3 className="item-title">{item.title}</h3>
      {item.summary && <p className="item-summary">{item.summary}</p>}
      {item.why_matters && (
        <p className="item-why">
          <strong>为何值得看 · </strong>
          {item.why_matters}
        </p>
      )}
      {item.original_excerpt && (
        <div className="item-excerpt">{item.original_excerpt}</div>
      )}
      <div className="item-foot">
        {item.author &&
          (aHref ? (
            <a href={aHref} target="_blank" rel="noopener noreferrer">
              {item.kind === "tweet" ? `@${item.author.replace(/^@/, "")}` : item.author}
            </a>
          ) : (
            <span>{item.author}</span>
          ))}
        {item.published_at && <span>{formatShanghaiDateTime(item.published_at)}</span>}
        {engParts.map((p) => (
          <span key={p} className="eng-chip">
            {p}
          </span>
        ))}
        {item.source_url && (
          <a href={item.source_url} target="_blank" rel="noopener noreferrer">
            看原文 →
          </a>
        )}
        <button
          type="button"
          className="linkish"
          onClick={() => setRead(toggleRead(item.id))}
        >
          {read ? "标为未读" : "标为已读"}
        </button>
        <button
          type="button"
          className="linkish"
          onClick={() => setStar(toggleStar(item.id))}
        >
          {star ? "取消收藏" : "收藏"}
        </button>
      </div>
    </article>
  );
}
