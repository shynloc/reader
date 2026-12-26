"use client";

import { useEffect, useMemo, useState } from "react";
import type { DigestItem } from "@/lib/types";
import {
  getReadIds,
  getStarIds,
  READER_STORAGE_EVENT,
} from "@/lib/readerStorage";

type Props = {
  topicSlug: string;
  date: string;
  items: DigestItem[];
};

export function DigestTools({ topicSlug, date, items }: Props) {
  const [filter, setFilter] = useState<"all" | "unread" | "star">("all");
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const onChange = () => {
      setTick((t) => t + 1);
    };
    window.addEventListener(READER_STORAGE_EVENT, onChange);
    return () => window.removeEventListener(READER_STORAGE_EVENT, onChange);
  }, []);

  const counts = useMemo(() => {
    void tick;
    const read = getReadIds();
    const star = getStarIds();
    const unread = items.filter((i) => !read.has(i.id)).length;
    const stars = items.filter((i) => star.has(i.id)).length;
    return { unread, stars, total: items.length };
  }, [items, tick]);

  useEffect(() => {
    const read = getReadIds();
    const star = getStarIds();
    document.querySelectorAll<HTMLElement>("[data-item-id]").forEach((el) => {
      const id = Number(el.dataset.itemId);
      let show = true;
      if (filter === "unread") show = !read.has(id);
      if (filter === "star") show = star.has(id);
      el.style.display = show ? "" : "none";
    });
  }, [filter, tick, items]);

  function exportMd(download: boolean) {
    const q = `topic=${encodeURIComponent(topicSlug)}&date=${encodeURIComponent(date)}${
      download ? "&download=1" : ""
    }`;
    window.open(`/api/export?${q}`, download ? "_self" : "_blank");
  }

  async function copyMd() {
    try {
      const q = `topic=${encodeURIComponent(topicSlug)}&date=${encodeURIComponent(date)}`;
      const res = await fetch(`/api/export?${q}`);
      const text = await res.text();
      await navigator.clipboard.writeText(text);
      alert("已复制 Markdown 到剪贴板");
    } catch {
      alert("复制失败，请改用下载");
    }
  }

  return (
    <div className="date-nav digest-tools">
      <button type="button" className="nav-tab" onClick={() => exportMd(false)}>
        预览 Markdown
      </button>
      <button type="button" className="nav-tab" onClick={() => exportMd(true)}>
        下载 .md
      </button>
      <button type="button" className="nav-tab" onClick={() => void copyMd()}>
        复制 MD
      </button>
      <button
        type="button"
        className={`nav-tab ${filter === "all" ? "active" : ""}`}
        onClick={() => setFilter("all")}
      >
        全部 {counts.total}
      </button>
      <button
        type="button"
        className={`nav-tab ${filter === "unread" ? "active" : ""}`}
        onClick={() => setFilter("unread")}
      >
        未读 {counts.unread}
      </button>
      <button
        type="button"
        className={`nav-tab ${filter === "star" ? "active" : ""}`}
        onClick={() => setFilter("star")}
      >
        收藏 {counts.stars}
      </button>
    </div>
  );
}
