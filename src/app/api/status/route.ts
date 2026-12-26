import { getPublicStatus } from "@/lib/data";

export const dynamic = "force-dynamic";

export async function GET() {
  const status = await getPublicStatus();
  return Response.json(status);
}
