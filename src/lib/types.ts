export type Topic = {
  id: number;
  name: string;
  slug: string;
  description: string;
  query_hints: string;
  enabled: boolean;
  sort_order: number;
  created_at: string;
};

export type DigestItem = {
  id: number;
  digest_id: number;
  kind: "tweet" | "news" | "other" | string;
  item_group: "hot" | "quality" | string;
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
};

export type Digest = {
  id: number;
  topic_id: number;
  digest_date: string;
  headline: string;
  overview: string;
  status: string;
  generated_at: string;
  meta: Record<string, unknown>;
  topic?: Topic;
  items?: DigestItem[];
};

export type UpsertDigestPayload = {
  topic_slug: string;
  digest_date: string;
  headline: string;
  overview: string;
  status?: string;
  meta?: Record<string, unknown>;
  items: Array<{
    kind?: string;
    item_group?: string;
    title: string;
    summary?: string;
    why_matters?: string;
    source_url?: string;
    author?: string;
    published_at?: string | null;
    engagement?: Record<string, unknown>;
    score?: number;
    original_excerpt?: string;
    sort_order?: number;
  }>;
};
