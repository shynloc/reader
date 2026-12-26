import { assertAdmin } from "@/lib/auth";
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
import { query } from "@/lib/db";
import { listTopics } from "@/lib/data";

export const dynamic = "force-dynamic";
export const GET=withLocalFreezeHttp(handleGET);
export const POST=withLocalFreezeHttp(handlePOST);
export const PATCH=withLocalFreezeHttp(handlePATCH);
export const DELETE=withLocalFreezeHttp(handleDELETE);

function slugify(raw: string) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-|-$/g, "");
}

async function handleGET(req: Request) {
  const denied = assertAdmin(req);
  if (denied) return denied;
  const includeDeleted = new URL(req.url).searchParams.get("all") === "1";
  if (includeDeleted) {
    const res = await query(`SELECT * FROM topics ORDER BY sort_order, id`);
    return Response.json({ topics: res.rows });
  }
  const topics = await listTopics(false);
  return Response.json({ topics });
}

async function handlePOST(req: Request) {
  const denied = assertAdmin(req);
  if (denied) return denied;

  const body = await req.json();
  const name = String(body.name || "").trim();
  const slug = slugify(body.slug || body.name || "");
  const description = String(body.description || "").trim();
  const query_hints = String(body.query_hints || "").trim();
  const sort_order = Number(body.sort_order ?? 0);
  const enabled = body.enabled !== false;

  if (!name || !slug) {
    return Response.json({ error: "name and slug required" }, { status: 400 });
  }

  const res = await query(
    `INSERT INTO topics (name, slug, description, query_hints, enabled, sort_order, deleted_at)
     VALUES ($1,$2,$3,$4,$5,$6, NULL)
     ON CONFLICT (slug) DO UPDATE SET
       name = EXCLUDED.name,
       description = EXCLUDED.description,
       query_hints = EXCLUDED.query_hints,
       enabled = EXCLUDED.enabled,
       sort_order = EXCLUDED.sort_order,
       deleted_at = NULL
     RETURNING *`,
    [name, slug, description, query_hints, enabled, sort_order]
  );

  return Response.json({ topic: res.rows[0] });
}

async function handlePATCH(req: Request) {
  const denied = assertAdmin(req);
  if (denied) return denied;

  const body = await req.json();
  const id = Number(body.id);
  if (!id) {
    return Response.json({ error: "id required" }, { status: 400 });
  }

  // restore soft-deleted
  if (body.restore === true) {
    const res = await query(
      `UPDATE topics SET deleted_at = NULL WHERE id = $1 RETURNING *`,
      [id]
    );
    if (!res.rows[0]) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({ topic: res.rows[0] });
  }

  const current = await query(
    `SELECT * FROM topics WHERE id = $1 AND deleted_at IS NULL`,
    [id]
  );
  if (!current.rows[0]) {
    return Response.json({ error: "not found" }, { status: 404 });
  }
  const row = current.rows[0] as Record<string, unknown>;

  const name = body.name !== undefined ? String(body.name).trim() : String(row.name);
  const slug = body.slug !== undefined ? slugify(body.slug) : String(row.slug);
  const description =
    body.description !== undefined
      ? String(body.description).trim()
      : String(row.description || "");
  const query_hints =
    body.query_hints !== undefined
      ? String(body.query_hints).trim()
      : String(row.query_hints || "");
  const sort_order =
    body.sort_order !== undefined ? Number(body.sort_order) : Number(row.sort_order);
  const enabled =
    body.enabled !== undefined ? Boolean(body.enabled) : Boolean(row.enabled);

  if (!name || !slug) {
    return Response.json({ error: "name and slug required" }, { status: 400 });
  }

  try {
    const res = await query(
      `UPDATE topics
       SET name=$2, slug=$3, description=$4, query_hints=$5, enabled=$6, sort_order=$7
       WHERE id=$1 AND deleted_at IS NULL
       RETURNING *`,
      [id, name, slug, description, query_hints, enabled, sort_order]
    );
    return Response.json({ topic: res.rows[0] });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "update failed";
    if (msg.includes("unique") || msg.includes("duplicate")) {
      return Response.json({ error: "slug already exists" }, { status: 409 });
    }
    throw e;
  }
}

async function handleDELETE(req: Request) {
  const denied = assertAdmin(req);
  if (denied) return denied;

  const url = new URL(req.url);
  const id = Number(url.searchParams.get("id") || "");
  const hard = url.searchParams.get("hard") === "1";
  if (!id) {
    return Response.json({ error: "id required" }, { status: 400 });
  }

  if (hard) {
    const res = await query(`DELETE FROM topics WHERE id = $1 RETURNING id, slug`, [id]);
    if (!res.rows[0]) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({ ok: true, deleted: res.rows[0], hard: true });
  }

  const res = await query(
    `UPDATE topics SET deleted_at = NOW(), enabled = FALSE WHERE id = $1 AND deleted_at IS NULL
     RETURNING id, slug, deleted_at`,
    [id]
  );
  if (!res.rows[0]) {
    return Response.json({ error: "not found" }, { status: 404 });
  }
  return Response.json({ ok: true, soft_deleted: res.rows[0] });
}
