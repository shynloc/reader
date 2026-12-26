import { getPublicStatus } from "@/lib/data";
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';

export const dynamic = "force-dynamic";
export const GET=withLocalFreezeHttp(handleGET);

async function handleGET() {
  const status = await getPublicStatus();
  return Response.json(status);
}
