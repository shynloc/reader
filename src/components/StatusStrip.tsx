import { formatShanghaiDateTime } from "@/lib/dates";
import type {PublicSchedulerHealth} from '@/lib/schedulerMeta';

export type PublicStatus = {
  timezone: string;
  today: string;
  any_today_ready: boolean;
  last_ready_at: string | null;
  topics: Array<{
    slug: string;
    name: string;
    enabled: boolean;
    has_today: boolean;
    latest_date: string | null;
    latest_generated_at: string | null;
    latest_item_count: number;
  }>;
  recent_runs: Array<{
    status: string;
    started_at: string;
    finished_at: string | null;
    message: string;
  }>;
  scheduler?: PublicSchedulerHealth;
};

export function StatusStrip({ status }: { status: PublicStatus }) {
  const lastRun = status.recent_runs[0];
  const enabled = status.topics.filter((t) => t.enabled);
  const missingToday = enabled.filter((t) => !t.has_today);

  let line = `时区 ${status.timezone} · 业务日 ${status.today}`;
  if (status.last_ready_at) {
    line += ` · 最近成报 ${formatShanghaiDateTime(status.last_ready_at)}`;
  }
  if (status.any_today_ready) {
    line += " · 今日已有日报";
  } else {
    line += " · 今日尚无日报产出记录";
  }
  if (missingToday.length) {
    line += ` · 今日无产出记录：${missingToday.map((t) => t.name).join("、")}`;
  }
  if (lastRun && lastRun.status === "failed") {
    line += " · 最近生成任务记录为失败";
  } else if (lastRun && lastRun.status === "running") {
    line += " · 最近任务记录为生成中（当前进度待核验）";
  }
  line += ' · '+(status.scheduler?.label||'调度状态待核验');

  return (
    <div className="meta-strip status-strip">
      {line}{" "}
      <a href="/status" style={{ color: "var(--stamp-red)", textDecoration: "underline" }}>
        详情
      </a>
    </div>
  );
}
