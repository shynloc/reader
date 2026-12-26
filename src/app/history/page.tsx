import Link from "next/link";
import { SiteHeader } from "@/components/SiteHeader";
import { listDigestDates, listTopics } from "@/lib/data";

export const dynamic = "force-dynamic";

export default async function HistoryPage() {
  const dates = await listDigestDates(60);
  const topics = await listTopics(true);
  const topic = topics[0];

  return (
    <>
      <SiteHeader active="history" />
      <main>
        <section className="paper tilt-right">
          <span className="dymo">ARCHIVE</span>
          <h1 className="section-title" style={{ marginTop: 10 }}>
            历史剪报
          </h1>
          <p className="overview" style={{ marginBottom: 16 }}>
            按业务日（Asia/Shanghai）归档。点击日期阅读当日日报。
          </p>
          {dates.length === 0 ? (
            <p className="empty">还没有生成过日报。</p>
          ) : (
            <div className="date-nav">
              {dates.map((d) => (
                <Link
                  key={d}
                  className="nav-tab"
                  href={topic ? `/?topic=${topic.slug}&date=${d}` : `/?date=${d}`}
                >
                  {d}
                </Link>
              ))}
            </div>
          )}
        </section>
      </main>
      <footer className="footer">
        <p>朝夕读报 · ARCHIVE</p>
      </footer>
    </>
  );
}
