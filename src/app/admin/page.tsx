import { SiteHeader } from "@/components/SiteHeader";
import { AdminPanel } from "@/components/AdminPanel";

export const dynamic = "force-dynamic";

export default function AdminPage() {
  return (
    <>
      <SiteHeader active="admin" />
      <main>
        <section className="paper tilt-left">
          <span className="dymo">ADMIN</span>
          <h1 className="section-title" style={{ marginTop: 10 }}>
            主题与任务
          </h1>
          <p className="overview" style={{ marginBottom: 14 }}>
            管理阅读主题（关键词 / 启用状态）。写入需 Admin Token（存在浏览器本地，不会发给他人）。
            公开访客无需登录即可阅读日报。
          </p>
          <AdminPanel />
        </section>
      </main>
      <footer className="footer">
        <p>朝夕读报 · ADMIN</p>
      </footer>
    </>
  );
}
