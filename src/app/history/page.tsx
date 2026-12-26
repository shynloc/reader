import Link from "next/link";
import { SiteHeader } from "@/components/SiteHeader";
import { listDigestDates, listTopics } from "@/lib/data";
import {dailyReaderHref} from '@/lib/reader-links';
import {withLocalFreezeLoader} from '@/lib/workbench/freeze-http';

export const dynamic = "force-dynamic";
export default withLocalFreezeLoader(HistoryPage,()=><><SiteHeader active="history"/><main><section className="paper empty" role="status"><h1>数据源维护中</h1><p>当前数据源暂时不可用，请稍后重试。</p></section></main></>);

async function HistoryPage() {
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
                  href={dailyReaderHref(topic?.slug,d)}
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
