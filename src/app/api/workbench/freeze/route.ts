import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
import {getLocalSourceHandoff,freezeLocalSourceHandoff} from '@/lib/workbench/freeze-control';
export const runtime='nodejs';
export const dynamic='force-dynamic';
export const GET=withLocalFreezeHttp(getLocalSourceHandoff);
export const POST=withLocalFreezeHttp(freezeLocalSourceHandoff);
