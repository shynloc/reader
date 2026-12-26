import { getDigestItems, getTopicBySlug, getDigest, listDigestDates } from "@/lib/data";
import { isValidDate } from "@/lib/dates";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const topicSlug = url.searchParams.get("topic") || "ai";
  const date = url.searchParams.get("date");
  const datesOnly = url.searchParams.get("dates") === "1";

  if (datesOnly) {
    const dates = await listDigestDates(60);
    return Response.json({ dates });
  }

  if (!date || !isValidDate(date)) {
    return Response.json({ error: "date=YYYY-MM-DD required" }, { status: 400 });
  }

  const topic = await getTopicBySlug(topicSlug);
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
