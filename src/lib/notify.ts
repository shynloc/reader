import { digestToMarkdown } from "./markdown";
import {dailyReaderHref} from './reader-links';
import type { Digest, DigestItem, Topic } from "./types";

type NotifyPayload = {
  topic: Topic;
  digest: Digest;
  items: DigestItem[];
  date: string;
};

export async function notifyDigestCreated(payload: NotifyPayload) {
  const base = process.env.APP_URL || "https://reader.jintao.co.uk";
  const link = base.replace(/\/+$/,'')+dailyReaderHref(payload.topic.slug,payload.date);
  const title = `【朝夕读报】${payload.topic.name} · ${payload.date}`;
  const md = digestToMarkdown(
    payload.topic,
    payload.digest,
    payload.items,
    payload.date
  );
  const summary = [
    title,
    payload.digest.headline,
    "",
    (payload.digest.overview || "").slice(0, 400),
    "",
    `共 ${payload.items.length} 条 · ${link}`,
    `RSS: ${base}/rss.xml`,
  ].join("\n");

  const results: Array<{ channel: string; ok: boolean; detail?: string }> = [];

  const webhook = process.env.NOTIFY_WEBHOOK_URL?.trim();
  if (webhook) {
    try {
      const res = await fetch(webhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: summary,
          title,
          link,
          topic: payload.topic.slug,
          date: payload.date,
          headline: payload.digest.headline,
          item_count: payload.items.length,
          markdown: md.slice(0, 12000),
        }),
      });
      results.push({
        channel: "webhook",
        ok: res.ok,
        detail: `status ${res.status}`,
      });
    } catch (e) {
      results.push({
        channel: "webhook",
        ok: false,
        detail: e instanceof Error ? e.message : "error",
      });
    }
  }

  const smtpHost = process.env.SMTP_HOST?.trim();
  const mailTo = process.env.NOTIFY_EMAIL_TO?.trim();
  if (smtpHost && mailTo) {
    try {
      const nodemailer = await import("nodemailer").catch(() => null);
      if (!nodemailer) {
        // lightweight SMTP via raw fetch not available — use simple sendmail-less HTTP note
        results.push({
          channel: "email",
          ok: false,
          detail: "nodemailer not installed; set NOTIFY_WEBHOOK_URL or install nodemailer",
        });
      } else {
        const transporter = nodemailer.createTransport({
          host: smtpHost,
          port: Number(process.env.SMTP_PORT || 587),
          secure: process.env.SMTP_SECURE === "1",
          auth:
            process.env.SMTP_USER && process.env.SMTP_PASSWORD
              ? {
                  user: process.env.SMTP_USER,
                  pass: process.env.SMTP_PASSWORD,
                }
              : undefined,
        });
        await transporter.sendMail({
          from: process.env.SMTP_FROM || process.env.SMTP_USER || "reader@localhost",
          to: mailTo,
          subject: title,
          text: summary,
          html: `<pre style="font-family:system-ui,sans-serif;white-space:pre-wrap">${escapeHtml(
            summary
          )}</pre><p><a href="${link}">打开读报</a></p>`,
        });
        results.push({ channel: "email", ok: true });
      }
    } catch (e) {
      results.push({
        channel: "email",
        ok: false,
        detail: e instanceof Error ? e.message : "error",
      });
    }
  }

  return results;
}

function escapeHtml(s: string) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
