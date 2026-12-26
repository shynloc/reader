import Link from "next/link";
import { SiteHeader } from "@/components/SiteHeader";
import { getPublicStatus } from "@/lib/data";
import { formatShanghaiDateTime } from "@/lib/dates";
import { schedulerHealth } from "@/lib/schedulerMeta";
import { getAnalyticsSummary } from "@/lib/analytics";
import { maybeSendRenewalReminder } from "@/lib/renewalNotify";

export const dynamic = "force-dynamic";

export default async function StatusPage() {
  const status = await getPublicStatus();
  const sched = schedulerHealth();

  // fire-and-forget renewal email if urgent (throttled inside)
  void maybeSendRenewalReminder().catch(() => {});

  let analytics: Awaited<ReturnType<typeof getAnalyticsSummary>> | null = null;
  try {
    analytics = await getAnalyticsSummary(14);
  } catch {
    analytics = null;
  }

  return (
    <>
      <SiteHeader active="status" />
      <main>
        <section className="paper tilt-left">
          <span className="dymo">MONITOR</span>
          <h1 className="section-title" style={{ marginTop: 10 }}>
            运行状态
          </h1>
          <p className="overview">
            业务日（{status.timezone}）：<strong>{status.today}</strong>
            <br />
            今日齐套：{status.any_today_ready ? "是" : "否"}
            <br />
            最近成报：
            {status.last_ready_at
              ? formatShanghaiDateTime(status.last_ready_at)
              : "—"}
          </p>
        </section>

        {analytics && (
          <section className="paper tilt-right">
            <span className="dymo">ANALYTICS</span>
            <h2 className="section-title" style={{ fontSize: "1.35rem", marginTop: 10 }}>
              阅读与访问
            </h2>
            <p className="overview">
              全站累计 PV：<strong>{analytics.total_views}</strong>
              <br />
              会话数（约）：<strong>{analytics.total_sessions}</strong>
              <br />
              今日 PV：<strong>{analytics.today_views}</strong>
              <br />
              近 {analytics.window_days} 日停留：均值{" "}
              <strong>{analytics.dwell.avg_seconds}s</strong> · 中位{" "}
              <strong>{analytics.dwell.p50_seconds}s</strong>
              （样本 {analytics.dwell.samples}）
            </p>

            <h3 className="item-title" style={{ marginTop: 14, fontSize: "1rem" }}>
              近 14 日每日 PV
            </h3>
            <ul className="about-list">
              {analytics.daily.map((d) => (
                <li key={d.day}>
                  {d.day} · {d.views}
                </li>
              ))}
              {analytics.daily.length === 0 && <li>暂无数据（打开站点后开始累计）</li>}
            </ul>

            <h3 className="item-title" style={{ marginTop: 14, fontSize: "1rem" }}>
              热门路径
            </h3>
            <ul className="about-list">
              {analytics.top_paths.map((p) => (
                <li key={p.path}>
                  <code>{p.path}</code> · {p.views}
                </li>
              ))}
              {analytics.top_paths.length === 0 && <li>暂无</li>}
            </ul>

            <h3 className="item-title" style={{ marginTop: 14, fontSize: "1rem" }}>
              来源域名
            </h3>
            <ul className="about-list">
              {analytics.top_referrers.map((r) => (
                <li key={r.host}>
                  {r.host} · {r.views}
                </li>
              ))}
              {analytics.top_referrers.length === 0 && <li>暂无</li>}
            </ul>

            <h3 className="item-title" style={{ marginTop: 14, fontSize: "1rem" }}>
              UTM source
            </h3>
            <ul className="about-list">
              {analytics.top_utm_sources.map((u) => (
                <li key={u.source}>
                  {u.source} · {u.views}
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="paper tilt-right">
          <div className="item-top" style={{ marginBottom: 8 }}>
            <span className="dymo">SCHEDULER</span>
            <span
              className={`heat-badge heat-${
                sched.expired ? "mega" : sched.urgent ? "high" : "mid"
              }`}
            >
              {sched.status}
            </span>
          </div>
          <h2 className="section-title" style={{ fontSize: "1.35rem" }}>
            定时任务续期
          </h2>
          <ul className="about-list">
            <li>日报任务 ID：{sched.meta.daily_task_id}</li>
            <li>当前 interval：{sched.meta.daily_interval}</li>
            <li>创建时间：{sched.meta.daily_created_at}</li>
            <li>已运行约 {sched.age_days} 天</li>
            <li>
              预计剩余寿命约 <strong>{sched.remaining_days}</strong> 天（平台约{" "}
              {sched.meta.daily_expires_hint_days} 天需续期）
            </li>
            {sched.meta.renewal_task_id && (
              <li>续期巡检任务：{sched.meta.renewal_task_id}</li>
            )}
          </ul>
          {sched.expired && (
            <p className="admin-error" style={{ marginTop: 12 }}>
              定时任务可能已过期。请在 Grok 会话中重建每日日报任务（见
              /opt/reader/docs/DAILY_TASK_PROMPT.md）。紧急时会发邮件提醒（24h 内最多一次）。
            </p>
          )}
          {sched.urgent && !sched.expired && (
            <p className="item-why" style={{ marginTop: 12 }}>
              <strong>续期提醒 · </strong>
              剩余不足 2 天，请尽快重建 durable 日更任务；也会邮件提醒（节流 24h）。
            </p>
          )}
          {sched.meta.notes && (
            <p className="overview" style={{ marginTop: 10, color: "var(--ink-light)" }}>
              {sched.meta.notes}
            </p>
          )}
        </section>

        <section className="paper">
          <span className="dymo">TOPICS</span>
          <h2 className="section-title" style={{ fontSize: "1.35rem", marginTop: 10 }}>
            各主题
          </h2>
          {status.topics.map((t) => (
            <article key={t.slug} className="item-card" style={{ transform: "none" }}>
              <div className="item-top">
                <span className="dymo">{t.slug}</span>
                <span className="dymo">{t.enabled ? "ON" : "OFF"}</span>
                <span className="dymo">{t.has_today ? "TODAY OK" : "NO TODAY"}</span>
              </div>
              <h3 className="item-title">{t.name}</h3>
              <p className="item-summary">
                最近日期：{t.latest_date || "—"} · {t.latest_item_count} 条
                {t.latest_headline ? ` · ${t.latest_headline}` : ""}
              </p>
              <div className="item-foot">
                {t.latest_generated_at && (
                  <span>生成 {formatShanghaiDateTime(t.latest_generated_at)}</span>
                )}
                <Link href={`/?topic=${t.slug}`}>打开 →</Link>
              </div>
            </article>
          ))}
        </section>

        <section className="paper tilt-left">
          <span className="dymo">RUNS</span>
          <h2 className="section-title" style={{ fontSize: "1.35rem", marginTop: 10 }}>
            最近生成任务
          </h2>
          {status.recent_runs.length === 0 ? (
            <p className="overview">暂无日志。</p>
          ) : (
            status.recent_runs.map((r, i) => (
              <div key={i} className="item-card" style={{ transform: "none" }}>
                <div className="item-top">
                  <span className="dymo">{r.status}</span>
                </div>
                <p className="item-summary" style={{ marginBottom: 0 }}>
                  {r.message || "—"}
                </p>
                <div className="item-foot">
                  <span>开始 {formatShanghaiDateTime(r.started_at)}</span>
                  {r.finished_at && (
                    <span>结束 {formatShanghaiDateTime(r.finished_at)}</span>
                  )}
                </div>
              </div>
            ))
          )}
        </section>
      </main>
      <footer className="footer">
        <p>
          <Link href="/admin">管理入口</Link> · reader.jintao.co.uk/status
        </p>
      </footer>
    </>
  );
}
