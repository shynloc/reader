import { getDigestItems, getTopicBySlug, getDigest, listDigestDates } from "@/lib/data";
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
import { isValidDate } from "@/lib/dates";

export const dynamic = "force-dynamic";
export const GET=withLocalFreezeHttp(handleGET);

async function handleGET(req: Request) {
  const url = new URL(req.url);
  const topicSlug = url.searchParams.get("topic") || "ai";
  const date = url.searchParams.get("date");
  const datesOnly = url.searchParams.get("dates") === "1";

  if (datesOnly) {
    const rawLimit = url.searchParams.get("limit");
    const before = url.searchParams.get("before") || undefined;
    if (rawLimit !== null && (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 3660)) {
      return Response.json({ error: "limit must be an integer between 1 and 3660" }, { status: 400 });
    }
    if (before && !isValidDate(before)) {
      return Response.json({ error: "before=YYYY-MM-DD required" }, { status: 400 });
    }
    const limit = rawLimit === null ? 60 : Number(rawLimit);
    const rows = await listDigestDates(limit + 1, before);
    const dates = rows.slice(0, limit), hasMore = rows.length > limit;
    return Response.json({ dates, limit, before: before || null, hasMore, nextBefore: hasMore ? dates.at(-1) : null, scope: "all-ready-digest-dates" });
  }

  if (!date || !isValidDate(date)) {
    return Response.json({ error: "date=YYYY-MM-DD required" }, { status: 400 });
  }

  const topic = await getTopicBySlug(topicSlug,true);
  if (!topic) {
    return Response.json({ error: "topic not found" }, { status: 404 });
  }

  const digest = await getDigest(topic.id, date);
  if (!digest) {
    return Response.json({ topic, digest: null, items: [] });
  }

  const items = await getDigestItems(digest.id);
  return Response.json({ topic, digest, items });
}
