"use client";

import { useCallback, useEffect, useState } from "react";

type Topic = {
  id: number;
  name: string;
  slug: string;
  description: string;
  query_hints: string;
  enabled: boolean;
  sort_order: number;
};

type Run = {
  id: number;
  status: string;
  started_at: string;
  finished_at: string | null;
  digest_date: string | null;
  message: string;
  stats: Record<string, unknown>;
};

const TOKEN_KEY = "reader_admin_token";

/** HTTP headers must be ISO-8859-1 / ByteString — strip paste junk & non-ASCII. */
function sanitizeToken(raw: string): string {
  return String(raw || "")
    .replace(/^\uFEFF/, "")
    .replace(/^Bearer\s+/i, "")
    .replace(/[\u200B-\u200D\uFEFF\u00A0]/g, "")
    .trim()
    .replace(/[^\x21-\x7E]/g, ""); // printable ASCII only (no spaces)
}

function adminHeaders(rawToken: string): HeadersInit {
  const t = sanitizeToken(rawToken);
  if (!t) {
    throw new Error("Token 为空或包含非法字符，请只粘贴英文/数字 token");
  }
  // Use ASCII-only header name/value; avoid putting non-latin in any header
  return {
    "Content-Type": "application/json",
    "X-Admin-Token": t,
    Authorization: `Bearer ${t}`,
  };
}

export function AdminPanel() {
  const [token, setToken] = useState("");
  const [unlocked, setUnlocked] = useState(false);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [notifyCfg, setNotifyCfg] = useState<{
    webhook: boolean;
    email: boolean;
    rss: string;
  } | null>(null);
  const [notifyTest, setNotifyTest] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    name: "",
    slug: "",
    description: "",
    query_hints: "",
    sort_order: "0",
  });

  useEffect(() => {
    const saved = sanitizeToken(sessionStorage.getItem(TOKEN_KEY) || "");
    if (saved) {
      setToken(saved);
      setUnlocked(true);
    }
  }, []);

  const load = useCallback(async () => {
    const clean = sanitizeToken(token);
    if (!clean) {
      setError("请粘贴有效的 Admin Token（仅英文数字）");
      return;
    }
    if (clean !== token) setToken(clean);
    setBusy(true);
    setError("");
    try {
      const h = adminHeaders(clean);
      const [tRes, rRes, nRes] = await Promise.all([
        fetch("/api/admin/topics", { headers: h }),
        fetch("/api/admin/runs", { headers: h }),
        fetch("/api/admin/notify-test", { headers: h }),
      ]);
      if (!tRes.ok) {
        throw new Error(tRes.status === 401 ? "Token 无效" : "加载主题失败");
      }
      const tJson = await tRes.json();
      setTopics(tJson.topics || []);
      if (rRes.ok) {
        const rJson = await rRes.json();
        setRuns(rJson.runs || []);
      }
      if (nRes.ok) {
        setNotifyCfg(await nRes.json());
      }
      sessionStorage.setItem(TOKEN_KEY, clean);
      setUnlocked(true);
    } catch (e) {
      setUnlocked(false);
      setError(e instanceof Error ? e.message : "加载失败");
    } finally {
      setBusy(false);
    }
  }, [token]);

  useEffect(() => {
    if (unlocked && token) {
      void load();
    }
  }, [unlocked]); // eslint-disable-line react-hooks/exhaustive-deps

  async function saveTopic(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/admin/topics", {
        method: "POST",
        headers: adminHeaders(token),
        body: JSON.stringify({
          name: form.name,
          slug: form.slug || form.name,
          description: form.description,
          query_hints: form.query_hints,
          sort_order: Number(form.sort_order) || 0,
          enabled: true,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "保存失败");
      setForm({ name: "", slug: "", description: "", query_hints: "", sort_order: "0" });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setBusy(false);
    }
  }

  async function toggleEnabled(t: Topic) {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/admin/topics", {
        method: "PATCH",
        headers: adminHeaders(token),
        body: JSON.stringify({ id: t.id, enabled: !t.enabled }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "更新失败");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新失败");
    } finally {
      setBusy(false);
    }
  }

  async function removeTopic(t: Topic) {
    if (
      !confirm(
        `确定软删除主题「${t.name}」？\n主题将隐藏（日报仍保留在库中）。\n硬删请联系运维。`
      )
    )
      return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/admin/topics?id=${t.id}`, {
        method: "DELETE",
        headers: adminHeaders(token),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "删除失败");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败");
    } finally {
      setBusy(false);
    }
  }

  function logout() {
    sessionStorage.removeItem(TOKEN_KEY);
    setToken("");
    setUnlocked(false);
    setTopics([]);
    setRuns([]);
  }

  if (!unlocked) {
    return (
      <div className="admin-box">
        <label className="admin-label">Admin Token</label>
        <input
          className="admin-input"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={token}
          onChange={(e) => setToken(sanitizeToken(e.target.value))}
          onPaste={(e) => {
            e.preventDefault();
            const text = e.clipboardData.getData("text");
            setToken(sanitizeToken(text));
          }}
          placeholder="paste ADMIN_TOKEN only"
        />
        <p className="overview" style={{ marginTop: 8, fontSize: "0.85rem", color: "var(--ink-light)" }}>
          只粘贴 token 字符串本身，不要带中文、空格或「Bearer」前缀。
        </p>
        <div className="date-nav" style={{ marginTop: 12 }}>
          <button
            type="button"
            className="nav-tab"
            disabled={!sanitizeToken(token) || busy}
            onClick={() => void load()}
          >
            解锁管理
          </button>
        </div>
        {error && <p className="admin-error">{error}</p>}
      </div>
    );
  }

  return (
    <div className="admin-box">
      <div className="date-nav" style={{ marginBottom: 16 }}>
        <button type="button" className="nav-tab" onClick={() => void load()} disabled={busy}>
          刷新
        </button>
        <button type="button" className="nav-tab" onClick={logout}>
          退出
        </button>
      </div>
      {error && <p className="admin-error">{error}</p>}

      <h2 className="group-head" style={{ marginTop: 8 }}>
        <span className="stamp">题</span>
        <span style={{ fontFamily: "var(--font-serif)", fontStyle: "italic", fontWeight: 900 }}>
          主题列表
        </span>
      </h2>

      {topics.map((t) => (
        <article key={t.id} className="item-card" style={{ transform: "none" }}>
          <div className="item-top">
            <span className="dymo">{t.slug}</span>
            <span className="dymo">{t.enabled ? "ON" : "OFF"}</span>
            <span style={{ fontFamily: "var(--font-mono)", fontSize: "0.72rem" }}>
              order {t.sort_order}
            </span>
          </div>
          <h3 className="item-title">{t.name}</h3>
          <p className="item-summary">{t.description || "（无描述）"}</p>
          <p className="item-why">
            <strong>检索提示 · </strong>
            {t.query_hints || "（未设置）"}
          </p>
          <div className="item-foot">
            <button type="button" className="linkish" onClick={() => void toggleEnabled(t)}>
              {t.enabled ? "停用" : "启用"}
            </button>
            <button type="button" className="linkish" onClick={() => void removeTopic(t)}>
              删除
            </button>
            <a href={`/daily?topic=${encodeURIComponent(t.slug)}`}>查看 →</a>
          </div>
        </article>
      ))}

      <h2 className="group-head">
        <span className="stamp">+</span>
        <span style={{ fontFamily: "var(--font-serif)", fontStyle: "italic", fontWeight: 900 }}>
          新增 / 覆盖主题
        </span>
      </h2>
      <form onSubmit={saveTopic} className="admin-form">
        <label className="admin-label">名称</label>
        <input
          className="admin-input"
          required
          value={form.name}
          onChange={(e) => setForm({ ...form, name: e.target.value })}
          placeholder="如：AI 工具"
        />
        <label className="admin-label">Slug（英文短名）</label>
        <input
          className="admin-input"
          value={form.slug}
          onChange={(e) => setForm({ ...form, slug: e.target.value })}
          placeholder="tools（可空，自动生成）"
        />
        <label className="admin-label">描述</label>
        <textarea
          className="admin-input"
          rows={2}
          value={form.description}
          onChange={(e) => setForm({ ...form, description: e.target.value })}
        />
        <label className="admin-label">检索提示（给 Agent 的关键词）</label>
        <textarea
          className="admin-input"
          rows={3}
          value={form.query_hints}
          onChange={(e) => setForm({ ...form, query_hints: e.target.value })}
          placeholder="AI tools, Cursor, Claude Code..."
        />
        <label className="admin-label">排序（数字越小越前）</label>
        <input
          className="admin-input"
          value={form.sort_order}
          onChange={(e) => setForm({ ...form, sort_order: e.target.value })}
        />
        <div className="date-nav" style={{ marginTop: 12 }}>
          <button type="submit" className="nav-tab" disabled={busy}>
            保存主题
          </button>
        </div>
      </form>

      <h2 className="group-head">
        <span className="stamp">推</span>
        <span style={{ fontFamily: "var(--font-serif)", fontStyle: "italic", fontWeight: 900 }}>
          摘要推送
        </span>
      </h2>
      <div className="paper" style={{ padding: "12px 14px", marginBottom: 14 }}>
        <p className="overview" style={{ marginBottom: 8 }}>
          RSS（无需配置）：
          <a href="/rss.xml" style={{ color: "var(--stamp-red)", marginLeft: 6 }}>
            /rss.xml
          </a>
        </p>
        <p className="overview" style={{ marginBottom: 8 }}>
          Webhook：{notifyCfg?.webhook ? "已配置" : "未配置（.env NOTIFY_WEBHOOK_URL）"}
          <br />
          邮件：{notifyCfg?.email ? "已配置" : "未配置（SMTP_* + NOTIFY_EMAIL_TO）"}
        </p>
        <p className="item-why" style={{ marginBottom: 10 }}>
          成报写入 API 时默认触发推送；在服务器 <code>.env</code> 填写通道后{" "}
          <code>docker compose up -d</code> 生效。
        </p>
        <button
          type="button"
          className="nav-tab"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setNotifyTest("");
            try {
              const res = await fetch("/api/admin/notify-test", {
                method: "POST",
                headers: adminHeaders(token),
              });
              const json = await res.json();
              setNotifyTest(JSON.stringify(json, null, 2));
            } catch (e) {
              setNotifyTest(e instanceof Error ? e.message : "测试失败");
            } finally {
              setBusy(false);
            }
          }}
        >
          发送测试推送
        </button>
        {notifyTest && (
          <pre className="item-excerpt" style={{ marginTop: 10 }}>
            {notifyTest}
          </pre>
        )}
      </div>

      <h2 className="group-head">
        <span className="stamp">跑</span>
        <span style={{ fontFamily: "var(--font-serif)", fontStyle: "italic", fontWeight: 900 }}>
          最近生成任务
        </span>
      </h2>
      {runs.length === 0 ? (
        <p className="overview">暂无任务日志。每日定时生成后会出现在这里。</p>
      ) : (
        runs.map((r) => (
          <div key={r.id} className="paper" style={{ padding: "12px 14px", marginBottom: 10 }}>
            <div className="item-top">
              <span className="dymo">{r.status}</span>
              <span style={{ fontFamily: "var(--font-mono)", fontSize: "0.72rem" }}>
                #{r.id} · {r.digest_date || "—"}
              </span>
            </div>
            <p className="item-summary" style={{ marginBottom: 0 }}>
              {r.message || "—"}
            </p>
            <div className="item-foot">
              <span>开始 {r.started_at}</span>
              {r.finished_at && <span>结束 {r.finished_at}</span>}
            </div>
          </div>
        ))
      )}
    </div>
  );
}
