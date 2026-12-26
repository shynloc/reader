import { readFileSync, existsSync } from "fs";
import { join } from "path";

export type SchedulerMeta = {
  daily_task_id: string;
  daily_interval: string;
  daily_created_at: string;
  daily_expires_hint_days: number;
  renewal_task_id?: string;
  notes?: string;
};

const FALLBACK: SchedulerMeta = {
  daily_task_id: "未配置",
  daily_interval: "13h",
  daily_created_at: "2026-07-28T11:57:16Z",
  daily_expires_hint_days: 7,
  notes: "平台定时任务约 7 天寿命；到期需重建",
};

function metaPaths() {
  return [
    join(process.cwd(), "docs", "scheduler-meta.json"),
    "/opt/reader/docs/scheduler-meta.json",
    "/app/docs/scheduler-meta.json",
  ];
}

export function loadSchedulerMeta(): SchedulerMeta {
  for (const p of metaPaths()) {
    try {
      if (existsSync(p)) {
        const raw = readFileSync(p, "utf8");
        return { ...FALLBACK, ...JSON.parse(raw) };
      }
    } catch {
      /* try next */
    }
  }
  return FALLBACK;
}

export function schedulerHealth(now = new Date()) {
  const meta = loadSchedulerMeta();
  const created = new Date(meta.daily_created_at);
  const ageMs = now.getTime() - created.getTime();
  const ageDays = ageMs / (24 * 3600 * 1000);
  const remaining = Math.max(0, meta.daily_expires_hint_days - ageDays);
  const urgent = remaining <= 2;
  const expired = remaining <= 0;
  return {
    meta,
    age_days: Math.round(ageDays * 10) / 10,
    remaining_days: Math.round(remaining * 10) / 10,
    urgent,
    expired,
    status: expired ? "expired_risk" : urgent ? "renew_soon" : "ok",
  };
}
