import { redirect } from 'next/navigation';
import { Workbench } from '@/components/workbench/Workbench';
import {legacyReaderRedirect} from '@/lib/reader-links';
export const dynamic='force-dynamic';
export default async function Home({searchParams}:{searchParams:Promise<{topic?:string;date?:string}>}) {
  const params=await searchParams;
  const legacy=legacyReaderRedirect(params);if(legacy)redirect(legacy);
  return <Workbench/>;
}
