import { assertAdmin } from "@/lib/auth";
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
import { notifyDigestCreated } from "@/lib/notify";
import type { Digest, DigestItem, Topic } from "@/lib/types";

export const dynamic = "force-dynamic";
export const POST=withLocalFreezeHttp(handlePOST);
export const GET=withLocalFreezeHttp(handleGET);

async function handlePOST(req: Request) {
  const denied = assertAdmin(req);
  if (denied) return denied;

  const topic: Topic = {
    id: 0,
    name: "测试主题",
    slug: "test",
    description: "",
    query_hints: "",
    enabled: true,
    sort_order: 0,
    created_at: new Date().toISOString(),
  };
  const digest: Digest = {
    id: 0,
    topic_id: 0,
    digest_date: new Date().toISOString().slice(0, 10),
    headline: "推送通道测试",
    overview: "这是朝夕读报的通知测试。若你收到此消息，说明 Webhook/邮件配置可用。",
    status: "ready",
    generated_at: new Date().toISOString(),
    meta: { test: true },
  };
  const items: DigestItem[] = [
    {
      id: 0,
      digest_id: 0,
      kind: "other",
      item_group: "quality",
      title: "测试条目",
      summary: "可忽略",
      why_matters: "验证推送",
      source_url: process.env.APP_URL || "https://reader.jintao.co.uk",
      author: "reader",
      published_at: null,
      engagement: { label: "test" },
      score: 1,
      original_excerpt: "notify test",
      sort_order: 0,
    },
  ];

  const channels = {
    webhook: Boolean(process.env.NOTIFY_WEBHOOK_URL?.trim()),
    email: Boolean(
      process.env.SMTP_HOST?.trim() && process.env.NOTIFY_EMAIL_TO?.trim()
    ),
  };

  const results = await notifyDigestCreated({
    topic,
    digest,
    items,
    date: digest.digest_date,
  });

  return Response.json({ channels_configured: channels, results });
}

async function handleGET(req: Request) {
  const denied = assertAdmin(req);
  if (denied) return denied;
  return Response.json({
    webhook: Boolean(process.env.NOTIFY_WEBHOOK_URL?.trim()),
    email: Boolean(
      process.env.SMTP_HOST?.trim() && process.env.NOTIFY_EMAIL_TO?.trim()
    ),
    rss: `${process.env.APP_URL || "https://reader.jintao.co.uk"}/rss.xml`,
  });
}
