import type { Metadata } from "next";
import { Suspense } from "react";
import "./globals.css";
import { ThemeToggle } from "@/components/ThemeToggle";
import { AnalyticsBeacon } from "@/components/AnalyticsBeacon";

export const metadata: Metadata = {
  title: "朝夕读报 · Reader",
  description: "AI 与自定义主题的每日剪报阅读器 —— 热度与质选并陈，中文解读。",
  metadataBase: new URL(process.env.APP_URL || "https://reader.jintao.co.uk"),
  alternates: {
    types: {
      "application/rss+xml": "/rss.xml",
    },
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link
          href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&family=Noto+Sans+SC:wght@400;500;700&display=swap"
          rel="stylesheet"
        />
        <link
          rel="alternate"
          type="application/rss+xml"
          title="朝夕读报 RSS"
          href="/rss.xml"
        />
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var t=localStorage.getItem('reader_theme');if(t==='dark'||(!t&&window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches)){document.documentElement.classList.add('dark-mode');}}catch(e){}})();`,
          }}
        />
      </head>
      <body>
        <ThemeToggle />
        <Suspense fallback={null}>
          <AnalyticsBeacon />
        </Suspense>
        <div className="site">{children}</div>
      </body>
    </html>
  );
}
