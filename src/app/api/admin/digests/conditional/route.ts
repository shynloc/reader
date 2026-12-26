import { POST as postDigest } from '../route';

// Dedicated endpoint makes an older server fail closed with 404 rather than
// silently ignoring a new create-only request field and replacing a digest.
export const dynamic = 'force-dynamic';
export async function POST(req: Request) {
  let body: unknown;
  try { body = await req.json(); } catch { return Response.json({ error: 'invalid json' }, { status: 400 }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return Response.json({ error: 'invalid json' }, { status: 400 });
  const request = new Request(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify({ ...body, notify: false, create_only: true }) });
  return postDigest(request);
}
