import type { Metadata } from "next";
import { Suspense } from "react";
import "./globals.css";
import { ThemeToggle } from "@/components/ThemeToggle";
import { AnalyticsBeacon } from "@/components/AnalyticsBeacon";
import { LegacyFrame } from '@/components/LegacyFrame';

export const metadata: Metadata = {
  title: "Reader · 自媒体工作台",
  description: "在同一个工作空间完成阅读、选题、创作、多平台发布与数据复盘。",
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
        <Suspense fallback={null}>
          <AnalyticsBeacon />
        </Suspense>
        <LegacyFrame>{children}</LegacyFrame>
      </body>
    </html>
  );
}
