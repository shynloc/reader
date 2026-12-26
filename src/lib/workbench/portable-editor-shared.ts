import {z} from 'zod';
import {normalizeWechatTypography} from '../wechat-typography';

export const MAX_PORTABLE_TOTAL_BYTES=35*1024*1024,MAX_PORTABLE_METADATA_BYTES=150000;
const id=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/),sha=z.string().regex(/^[a-f0-9]{64}$/),path=z.string().regex(/^images\/img-[a-f0-9]{64}\.(?:png|jpg|webp|gif)$/);
const taxonomy=z.array(z.union([z.string().max(300),z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)])).max(100);
const typography=z.unknown().transform((value,ctx)=>{try{return normalizeWechatTypography(value);}catch{ctx.addIssue({code:'custom',message:'公众号排版参数无效。'});return z.NEVER;}}).optional();
const shared={
  identity:sha,record:z.object({kind:z.enum(['projects','variants']),id,revision:z.number().int().min(1),createdAt:z.string().datetime(),updatedAt:z.string().datetime()}).strict(),
  title:z.string().max(1000),platform:z.enum(['source','wechat','x_post','x_thread','x_article','wordpress','manual']),bodySha256:sha,
  fields:z.object({theme:z.string().max(100),summary:z.string().max(20000),slug:z.string().max(500),tags:taxonomy,categories:taxonomy,cover:z.union([z.literal(''),path]),coverAlt:z.string().max(3000),mediaAssets:z.array(path).max(400),typography}).strict(),
  source:z.object({projectId:id,projectRevision:z.number().int().min(1),projectTitle:z.string().max(1000),context:z.string().max(150000),sourceDate:z.string().max(100).nullable(),baselineFingerprint:z.union([z.string().regex(/^sha256:[a-f0-9]{64}$/),z.null()]),origin:z.string().max(100)}).strict(),
  assets:z.array(z.object({id:z.string().regex(/^img-[a-f0-9]{64}$/),path,name:z.string().max(180),mime:z.enum(['image/png','image/jpeg','image/webp','image/gif']),sha256:sha,byteLength:z.number().int().positive().max(10*1024*1024),width:z.number().int().positive(),height:z.number().int().positive()}).strict()).max(400),
  historyIncluded:z.literal(false),executionAuthorityIncluded:z.literal(false),
};
export const portableXRenderSchema=z.object({version:z.literal(1),converterVersion:z.string().min(1).max(100),targetProfileVersion:z.string().min(1).max(100),bodySha256:sha,parts:z.array(z.object({nodeId:z.string().regex(/^b\d+$/),assets:z.array(z.object({path:path.refine(value=>value.endsWith('.png')),sha256:sha}).strict()).min(1).max(30)}).strict()).min(1).max(50)}).strict().superRefine((value,ctx)=>{if(value.parts.reduce((sum,part)=>sum+part.assets.length,0)>100)ctx.addIssue({code:'custom',message:'派生图片超过100张。'});});
const v1=z.object({version:z.literal(1),...shared}).strict(),v2=z.object({version:z.literal(2),...shared,xRender:portableXRenderSchema}).strict();
export const portableEditorSchema=z.discriminatedUnion('version',[v1,v2]).superRefine((value,ctx)=>{if(value.record.kind==='projects'&&value.platform!=='source'||value.record.kind==='variants'&&value.platform==='source')ctx.addIssue({code:'custom',message:'稿件类型与平台不一致。'});if(new Set(value.assets.map(asset=>asset.path)).size!==value.assets.length)ctx.addIssue({code:'custom',message:'图片路径重复。'});if(value.version===2&&(value.record.kind!=='variants'||value.platform!=='x_article'||value.xRender.bodySha256!==value.bodySha256))ctx.addIssue({code:'custom',message:'派生图片仅支持绑定 X 长文及同一正文。'});});
export type PortableXRender=z.infer<typeof portableXRenderSchema>;
export type PortableEditorMetadata=z.infer<typeof portableEditorSchema>;
export type PortableExportRequest={projectId:string;variantId?:string;revision:number;projectRevision?:number;fingerprint?:string};
export type PortableExportPreview={canExport:boolean;fingerprint:string;title:string;platform:string;recordId:string;revision:number;sourceProjectId:string;sourceProjectRevision:number;images:{name:string;mime:string;bytes:number;sha256:string}[];totalBytes:number;issues:{code:string;message:string}[];warnings:string[]};
