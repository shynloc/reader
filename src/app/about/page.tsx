import { SiteHeader } from "@/components/SiteHeader";

export default function AboutPage() {
  return (
    <>
      <SiteHeader active="about" />
      <main>
        <section className="paper tilt-left">
          <span className="dymo">ABOUT</span>
          <h1 className="section-title" style={{ marginTop: 10 }}>
            关于朝夕读报
          </h1>
          <div className="overview">
            <p>
              「朝夕读报」是钉在软木板上的每日情报剪报：由 Grok Agent 检索 X
              与公开网页，筛选过去约 24 小时的热点与高质量内容，整理成中文为主、附英文摘录的日报。
            </p>
            <ul className="about-list">
              <li>默认主题：AI 朝闻 · AI 工具 · 公司与市场</li>
              <li>结构：热度榜与质选大约各半，每主题约 20 条</li>
              <li>时区：Asia/Shanghai，目标每日清晨更新</li>
              <li>深色模式：右上角拉绳 / 「深色」按钮（暖暗桌面）</li>
              <li>订阅：RSS <a href="/rss.xml">/rss.xml</a>；可选 Webhook / 邮件</li>
              <li>首页「今日必看」跨主题精选；可导出 Markdown、已读/收藏</li>
              <li>状态页：定时续期 + 访问统计（PV / 来源 / 停留）</li>
              <li>公开阅读；内容来自公开来源，仅供参考</li>
            </ul>
            <p style={{ marginTop: 14 }}>
              视觉语言与{" "}
              <a href="https://jintao.co.uk" style={{ color: "var(--stamp-red)", textDecoration: "underline" }}>
                jintao.co.uk
              </a>{" "}
              /{" "}
              <a href="https://jintaoblog.com" style={{ color: "var(--stamp-red)", textDecoration: "underline" }}>
                朝夕见闻志
              </a>{" "}
              同源：剪贴本、纸张、胶带与印章红。
            </p>
          </div>
        </section>
      </main>
      <footer className="footer">
        <p>reader.jintao.co.uk</p>
      </footer>
    </>
  );
}
