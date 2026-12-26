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
              「朝夕读报」是钉在软木板上的行业情报剪报：由 Hermes 早班任务调度，
              使用 RSS 白名单与 MiMo 原生网页搜索发现内容，再由 MiMo 整理成中文为主、附英文摘录的日报，关注过去约 24–36 小时的热点与高质量内容。
            </p>
            <ul className="about-list">
              <li>默认主题：AI 朝闻 · AI 工具 · 公司与市场</li>
              <li>结构：热度榜与质选大约各半，每主题约 20 条</li>
              <li>时区：Asia/Shanghai；早班按各主题的日历日采集间隔检查到期资格，保存配置不立即生成日报。</li>
              <li>深色模式：右上角拉绳 / 「深色」按钮（暖暗桌面）</li>
              <li>订阅：RSS <a href="/rss.xml">/rss.xml</a>；可选 Webhook / 邮件</li>
              <li>公开阅读页提供跨主题精选、Markdown 导出和历史日报；登录后可统一管理素材、选题、稿件与阅读状态。</li>
              <li>公开状态页只展示日报产出与基础可用性；维护详情和访问统计在私人工作台中查看。没有新鲜调度证据时显示待核验，不能由历史日报推断调度在线。</li>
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
