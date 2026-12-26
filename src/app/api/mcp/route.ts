import {handleWorkbenchMcp} from '@/lib/workbench/mcp';
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
export const runtime='nodejs';
export const dynamic='force-dynamic';
export const POST=withLocalFreezeHttp(handleWorkbenchMcp,{mcp:true});
export const GET=withLocalFreezeHttp(handleWorkbenchMcp,{mcp:true});
export const DELETE=withLocalFreezeHttp(handleWorkbenchMcp,{mcp:true});
