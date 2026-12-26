import { assertAdmin } from "@/lib/auth";
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
import { query } from "@/lib/db";

export const dynamic = "force-dynamic";
export const POST=withLocalFreezeHttp(handlePOST);
export const GET=withLocalFreezeHttp(handleGET);

/** Start or finish a generation run log entry */
async function handlePOST(req: Request) {
  const denied = assertAdmin(req);
  if (denied) return denied;

  const body = await req.json();
  const action = String(body.action || "start");

  if (action === "start") {
    const digest_date = body.digest_date ? String(body.digest_date) : null;
    const message = String(body.message || "generation started");
    const res = await query(
      `INSERT INTO generation_runs (status, digest_date, message, stats)
       VALUES ('running', $1::date, $2, $3::jsonb)
       RETURNING *`,
      [digest_date, message, JSON.stringify(body.stats || {})]
    );
    return Response.json({ run: res.rows[0] });
  }

  if (action === "finish") {
    const id = Number(body.id);
    if (!id) {
      return Response.json({ error: "id required" }, { status: 400 });
    }
    const status = String(body.status || "ok");
    const message = String(body.message || "");
    const res = await query(
      `UPDATE generation_runs
       SET status = $2,
           finished_at = NOW(),
           message = $3,
           stats = COALESCE($4::jsonb, stats),
           digest_date = COALESCE($5::date, digest_date)
       WHERE id = $1
       RETURNING *`,
      [
        id,
        status,
        message,
        body.stats ? JSON.stringify(body.stats) : null,
        body.digest_date || null,
      ]
    );
    if (!res.rows[0]) {
      return Response.json({ error: "not found" }, { status: 404 });
    }
    return Response.json({ run: res.rows[0] });
  }

  return Response.json({ error: "action must be start|finish" }, { status: 400 });
}

async function handleGET(req: Request) {
  const denied = assertAdmin(req);
  if (denied) return denied;
  const res = await query(
    `SELECT * FROM generation_runs ORDER BY started_at DESC LIMIT 30`
  );
  return Response.json({ runs: res.rows });
}
