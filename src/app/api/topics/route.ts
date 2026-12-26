import { listTopics } from "@/lib/data";

export const dynamic = "force-dynamic";

export async function GET() {
  const topics = await listTopics(true);
  return Response.json({ topics });
}
