import type { Digest, DigestItem, Topic } from "./types";
import { dailyReaderHref } from "./reader-links";

function engLine(eng: Record<string, unknown>) {
  const parts: string[] = [];
  if (eng.likes != null) parts.push(`赞 ${eng.likes}`);
  if (eng.reposts != null) parts.push(`转 ${eng.reposts}`);
  if (eng.replies != null) parts.push(`评 ${eng.replies}`);
  if (eng.views != null) parts.push(`阅 ${eng.views}`);
  if (eng.label) parts.push(String(eng.label));
  return parts.join(" · ");
}

function renderItem(item: DigestItem, idx: number) {
  const lines: string[] = [];
  lines.push(`### ${idx + 1}. ${item.title}`);
  lines.push("");
  if (item.summary) {
    lines.push(item.summary);
    lines.push("");
  }
  if (item.why_matters) {
    lines.push(`**为何值得看：** ${item.why_matters}`);
    lines.push("");
  }
  if (item.original_excerpt) {
    lines.push(`> ${item.original_excerpt.replace(/\n/g, "\n> ")}`);
    lines.push("");
  }
  const meta: string[] = [];
  if (item.author) meta.push(`@${item.author.replace(/^@/, "")}`);
  const e = engLine(item.engagement || {});
  if (e) meta.push(e);
  if (item.source_url) meta.push(`[原文](${item.source_url})`);
  if (meta.length) {
    lines.push(meta.join(" · "));
    lines.push("");
  }
  return lines.join("\n");
}

export function digestToMarkdown(
  topic: Topic,
  digest: Digest,
  items: DigestItem[],
  date: string
) {
  const hot = items.filter((i) => i.item_group === "hot");
  const quality = items.filter((i) => i.item_group !== "hot");
  const parts: string[] = [];

  parts.push(`# ${digest.headline || `${topic.name} · ${date}`}`);
  parts.push("");
  parts.push(`> 朝夕读报 · ${topic.name} · ${date} · Asia/Shanghai`);
  parts.push("");
  if (digest.overview) {
    parts.push("## 今日综述");
    parts.push("");
    parts.push(digest.overview);
    parts.push("");
  }
  if (hot.length) {
    parts.push("## 热度榜");
    parts.push("");
    hot.forEach((it, i) => parts.push(renderItem(it, i)));
  }
  if (quality.length) {
    parts.push("## 质选");
    parts.push("");
    quality.forEach((it, i) => parts.push(renderItem(it, i)));
  }
  parts.push("---");
  parts.push("");
  parts.push(`来源：https://reader.jintao.co.uk${dailyReaderHref(topic.slug,date)}`);
  parts.push("");
  return parts.join("\n");
}
