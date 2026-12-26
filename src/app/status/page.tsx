import Link from "next/link";
import { SiteHeader } from "@/components/SiteHeader";
import { getPublicStatus } from "@/lib/data";
import { formatShanghaiDateTime } from "@/lib/dates";
import {withLocalFreezeLoader} from '@/lib/workbench/freeze-http';

export const dynamic = "force-dynamic";
export default withLocalFreezeLoader(StatusPage,()=><><SiteHeader active="status"/><main><section className="paper empty" role="status"><h1>数据源维护中</h1><p>当前数据源暂时不可用，请稍后重试。</p></section></main></>);

async function StatusPage() {
  const status = await getPublicStatus();
  const sched = status.scheduler;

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
            今日已有日报产出记录：{status.any_today_ready ? "是" : "否"}
            <br />
            最近成报：
            {status.last_ready_at
              ? formatShanghaiDateTime(status.last_ready_at)
              : "—"}
            <br />
            日报产出与生成日志来自数据库，不代表定时调度当前在线；各主题可按不同日历日间隔采集。
          </p>
        </section>

        <section className="paper tilt-right">
          <div className="item-top" style={{ marginBottom: 8 }}>
            <span className="dymo">SCHEDULER</span>
            <span
              className={`heat-badge heat-${
                sched.status === 'failed' ? "mega" : sched.status === 'overdue' ? "high" : "mid"
              }`}
            >
              {sched.label}
            </span>
          </div>
          <h2 className="section-title" style={{ fontSize: "1.35rem" }}>
            日报调度证据
          </h2>
          <ul className="about-list">
            <li>执行契约：Hermes cron 调度，RSS 白名单发现，MiMo 搜索与成稿。</li>
            <li>状态：{sched.label}</li>
            <li>证据观察时间：{sched.observed_at ? formatShanghaiDateTime(sched.observed_at) : '尚未实时核验'}</li>
            <li>执行源提供的下次计划：{sched.next_run_at ? formatShanghaiDateTime(sched.next_run_at) : '待核验，不推算'}</li>
          </ul>
          <p className="overview" style={{ marginTop: 10, color: "var(--ink-light)" }}>{sched.message}</p>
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
                <Link href={`/daily?topic=${encodeURIComponent(t.slug)}`}>打开 →</Link>
              </div>
            </article>
          ))}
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
