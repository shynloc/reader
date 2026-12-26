import { schedulerHealth } from "./schedulerMeta";
import { query } from "./db";

/** Send email when scheduler is near expiry; at most once per 24h. */
export async function maybeSendRenewalReminder() {
  const health = schedulerHealth();
  if (!health.urgent && !health.expired) {
    return { sent: false, reason: "not_due" as const, health };
  }

  const smtpHost = process.env.SMTP_HOST?.trim();
  const mailTo = process.env.NOTIFY_EMAIL_TO?.trim();
  if (!smtpHost || !mailTo) {
    return { sent: false, reason: "no_email" as const, health };
  }

  // throttle via generation_runs style marker in a simple table-less way:
  // use digests meta? better: insert into generation_runs with special message
  const recent = await query(
    `SELECT id FROM generation_runs
     WHERE message LIKE 'renewal-reminder%'
       AND started_at > NOW() - INTERVAL '24 hours'
     LIMIT 1`
  );
  if (recent.rows[0]) {
    return { sent: false, reason: "throttled" as const, health };
  }

  const nodemailer = await import("nodemailer").catch(() => null);
  if (!nodemailer) {
    return { sent: false, reason: "no_nodemailer" as const, health };
  }

  const title = health.expired
    ? "【朝夕读报】定时任务可能已过期，请续期"
    : `【朝夕读报】定时任务约剩 ${health.remaining_days} 天，请准备续期`;

  const text = [
    title,
    "",
    `任务 ID: ${health.meta.daily_task_id}`,
    `interval: ${health.meta.daily_interval}`,
    `创建: ${health.meta.daily_created_at}`,
    `已运行约 ${health.age_days} 天 · 剩余约 ${health.remaining_days} 天`,
    "",
    "请打开 https://reader.jintao.co.uk/status 查看，",
    "并按 /opt/reader/docs/DAILY_TASK_PROMPT.md 重建 durable 日更任务。",
    "续期后更新 /opt/reader/docs/scheduler-meta.json。",
  ].join("\n");

  const transporter = nodemailer.createTransport({
    host: smtpHost,
    port: Number(process.env.SMTP_PORT || 465),
    secure: process.env.SMTP_SECURE === "1",
    auth:
      process.env.SMTP_USER && process.env.SMTP_PASSWORD
        ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD }
        : undefined,
  });

  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER || mailTo,
    to: mailTo,
    subject: title,
    text,
  });

  await query(
    `INSERT INTO generation_runs (status, message, finished_at, stats)
     VALUES ('ok', $1, NOW(), $2::jsonb)`,
    [
      `renewal-reminder remaining=${health.remaining_days}`,
      JSON.stringify({ type: "renewal", remaining_days: health.remaining_days }),
    ]
  );

  return { sent: true, reason: "ok" as const, health };
}
