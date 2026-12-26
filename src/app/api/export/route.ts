import { getDigestItems, getTopicBySlug, getDigest } from "@/lib/data";
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
import { isValidDate } from "@/lib/dates";
import { digestToMarkdown } from "@/lib/markdown";

export const dynamic = "force-dynamic";
export const GET=withLocalFreezeHttp(handleGET);

async function handleGET(req: Request) {
  const url = new URL(req.url);
  const topicSlug = url.searchParams.get("topic") || "ai";
  const date = url.searchParams.get("date") || "";
  const download = url.searchParams.get("download") === "1";

  if (!isValidDate(date)) {
    return Response.json({ error: "date=YYYY-MM-DD required" }, { status: 400 });
  }

  const topic = await getTopicBySlug(topicSlug);
  if (!topic) {
    return Response.json({ error: "topic not found" }, { status: 404 });
  }
  const digest = await getDigest(topic.id, date);
  if (!digest) {
    return Response.json({ error: "digest not found" }, { status: 404 });
  }
  const items = await getDigestItems(digest.id);
  const md = digestToMarkdown(topic, digest, items, date);

  const headers: Record<string, string> = {
    "Content-Type": "text/markdown; charset=utf-8",
  };
  if (download) {
    headers["Content-Disposition"] =
      `attachment; filename="reader-${topic.slug}-${date}.md"`;
  }
  return new Response(md, { headers });
}
