import {query} from './db';

// Parse/privilege-check required migrated columns while WHERE FALSE prevents reading any user rows.
// Deliberately no schema initialization, no workbench auth import and no optional lazy feature tables.
const probe=`SELECT
  t.id,t.name,t.slug,t.description,t.enabled,t.query_hints,t.sort_order,t.created_at,t.deleted_at,t.collection_interval_days,
  d.id,d.topic_id,d.digest_date,d.headline,d.overview,d.status,d.generated_at,d.notified_at,d.meta,
  i.id,i.digest_id,i.kind,i.item_group,i.title,i.summary,i.why_matters,i.source_url,i.author,i.published_at,i.engagement,i.score,i.original_excerpt,i.sort_order,
  g.id,g.status,g.started_at,g.finished_at,g.digest_date,g.message,g.stats,
  pv.id,pv.session_id,pv.path,pv.referrer,pv.referrer_host,pv.utm_source,pv.utm_medium,pv.utm_campaign,pv.user_agent,pv.ip_hash,pv.created_at,
  pw.id,pw.session_id,pw.path,pw.duration_ms,pw.created_at,
  u.id,u.owner_slot,u.email,u.name,u.password_hash,u.created_at,s.token_hash,s.user_id,s.expires_at,s.created_at,
  a.id,a.name,a.token_hash,a.scopes,a.revoked_at,a.last_used_at,a.created_at,
  r.id,r.kind,r.data->>'type',r.revision+0,r.created_at,r.updated_at,r.deleted_at,
  v.record_id,v.revision,v.data,v.actor_id,v.created_at,rs.record_id,rs.encrypted,rs.names,rs.updated_at,
  k.actor_id,k.operation,k.key,k.fingerprint,k.result,k.created_at,
  au.id,au.actor_id,au.actor_type,au.actor_name,au.action,au.resource_kind,au.resource_id,au.details,au.created_at,
  ik.key,ik.kind,ik.article_id,ik.url,ik.source_id,ik.details,ik.created_at
 FROM topics t CROSS JOIN digests d CROSS JOIN digest_items i CROSS JOIN generation_runs g
 CROSS JOIN page_views pv CROSS JOIN page_dwells pw
 CROSS JOIN wb_users u CROSS JOIN wb_sessions s CROSS JOIN wb_agents a
 CROSS JOIN wb_records r CROSS JOIN wb_record_versions v CROSS JOIN wb_record_secrets rs
 CROSS JOIN wb_idempotency k CROSS JOIN wb_audit au CROSS JOIN wb_article_ingest_keys ik
 WHERE FALSE`;
export async function databaseReady():Promise<boolean>{
  try{await query(probe);return true;}catch{return false;}
}
