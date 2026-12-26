import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url && !process.env.LOCAL_PGLITE_PATH) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const client = process.env.LOCAL_PGLITE_PATH
  ? new (await import('@electric-sql/pglite')).PGlite(process.env.LOCAL_PGLITE_PATH)
  : new pg.Client({ connectionString: url });

const sql = `
CREATE TABLE IF NOT EXISTS topics (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  query_hints TEXT NOT NULL DEFAULT '',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE topics ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE topics ADD COLUMN IF NOT EXISTS collection_interval_days INTEGER NOT NULL DEFAULT 1 CHECK(collection_interval_days BETWEEN 1 AND 365);

CREATE TABLE IF NOT EXISTS digests (
  id SERIAL PRIMARY KEY,
  topic_id INT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  digest_date DATE NOT NULL,
  headline TEXT NOT NULL DEFAULT '',
  overview TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ready',
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (topic_id, digest_date)
);

ALTER TABLE digests ADD COLUMN IF NOT EXISTS notified_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS digest_items (
  id SERIAL PRIMARY KEY,
  digest_id INT NOT NULL REFERENCES digests(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'other',
  item_group TEXT NOT NULL DEFAULT 'quality',
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  why_matters TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '',
  published_at TIMESTAMPTZ,
  engagement JSONB NOT NULL DEFAULT '{}'::jsonb,
  score REAL NOT NULL DEFAULT 0,
  original_excerpt TEXT NOT NULL DEFAULT '',
  sort_order INT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS generation_runs (
  id SERIAL PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'running',
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  digest_date DATE,
  message TEXT NOT NULL DEFAULT '',
  stats JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- page analytics
CREATE TABLE IF NOT EXISTS page_views (
  id BIGSERIAL PRIMARY KEY,
  session_id TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '/',
  referrer TEXT NOT NULL DEFAULT '',
  referrer_host TEXT NOT NULL DEFAULT '',
  utm_source TEXT NOT NULL DEFAULT '',
  utm_medium TEXT NOT NULL DEFAULT '',
  utm_campaign TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  ip_hash TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS page_dwells (
  id BIGSERIAL PRIMARY KEY,
  session_id TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '/',
  duration_ms INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_digests_date ON digests(digest_date DESC);
CREATE INDEX IF NOT EXISTS idx_digest_items_digest ON digest_items(digest_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_topics_enabled ON topics(enabled, sort_order);
CREATE INDEX IF NOT EXISTS idx_generation_runs_started ON generation_runs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_page_views_created ON page_views(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_page_views_path ON page_views(path, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_page_views_ref_host ON page_views(referrer_host, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_page_dwells_created ON page_dwells(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_topics_deleted ON topics(deleted_at);

INSERT INTO topics (name, slug, description, query_hints, enabled, sort_order)
VALUES
(
  'AI 朝闻',
  'ai',
  'AI 行业综合热点：模型发布、研究突破、舆论与政策，面向自媒体选题的每日剪报。',
  'AI news, OpenAI, Anthropic, Google DeepMind, xAI, Grok, Claude, GPT, LLM, agents, model release, AI research, AI policy',
  TRUE,
  0
),
(
  'AI 工具',
  'tools',
  'AI 产品与开发者工具：IDE、Agent、插件、工作流与效率工具实测向选题。',
  'AI tools, Cursor, Claude Code, ChatGPT, Copilot, agent tools, MCP, AI workflow, Midjourney, Runway, AI SaaS product launch',
  TRUE,
  1
),
(
  '公司与市场',
  'market',
  'AI 公司动态、融资并购、算力基建、股价与市场叙事。',
  'AI funding, OpenAI valuation, Anthropic funding, NVIDIA AI, data center, AI IPO, M&A, market, capex, GPU demand',
  TRUE,
  2
)
-- Seeds fill missing topics only. Existing rows are Owner configuration,
-- including archived slugs, and must survive every schema migration unchanged.
ON CONFLICT (slug) DO NOTHING;
`;

async function main() {
  if (process.env.LOCAL_PGLITE_PATH) await client.waitReady;
  else await client.connect();
  try {
    if (process.env.LOCAL_PGLITE_PATH) await client.exec(sql);
    else await client.query(sql);
    console.log("migrate ok");
  } finally {
    if (process.env.LOCAL_PGLITE_PATH) await client.close();
    else await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
