/** Format engagement numbers and derive heat level for display. */

export function formatCount(n: unknown): string {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return "";
  if (v >= 100_000_000) return `${(v / 100_000_000).toFixed(1).replace(/\.0$/, "")}亿`;
  if (v >= 10_000) return `${(v / 10_000).toFixed(1).replace(/\.0$/, "")}万`;
  if (v >= 1000) return `${(v / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.round(v));
}

export type HeatLevel = "mega" | "high" | "mid" | "low" | "none";

export function heatFromEngagement(
  eng: Record<string, unknown> | null | undefined,
  score = 0
): { level: HeatLevel; label: string; rank: number } {
  const likes = Number(eng?.likes ?? 0) || 0;
  const reposts = Number(eng?.reposts ?? 0) || 0;
  const views = Number(eng?.views ?? 0) || 0;
  const labelHint = String(eng?.label || "");

  // composite proxy
  const heat = likes + reposts * 3 + views / 500 + score * 20;

  if (labelHint.includes("爆") || heat >= 50000 || likes >= 10000) {
    return { level: "mega", label: "爆", rank: 4 };
  }
  if (heat >= 5000 || likes >= 1000 || score >= 90) {
    return { level: "high", label: "高", rank: 3 };
  }
  if (heat >= 500 || likes >= 100 || score >= 75) {
    return { level: "mid", label: "中", rank: 2 };
  }
  if (score > 0 || likes > 0 || reposts > 0) {
    return { level: "low", label: "低", rank: 1 };
  }
  return { level: "none", label: "—", rank: 0 };
}

export function engagementParts(eng: Record<string, unknown> | null | undefined) {
  const parts: string[] = [];
  if (!eng) return parts;
  const likes = formatCount(eng.likes);
  const reposts = formatCount(eng.reposts);
  const replies = formatCount(eng.replies);
  const views = formatCount(eng.views);
  if (likes) parts.push(`赞 ${likes}`);
  if (reposts) parts.push(`转 ${reposts}`);
  if (replies) parts.push(`评 ${replies}`);
  if (views) parts.push(`阅 ${views}`);
  if (eng.label) parts.push(String(eng.label));
  return parts;
}
