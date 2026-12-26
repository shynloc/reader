export const recordKinds = ['articles','sources','topics','projects','variants','accounts','metrics','tasks','connectors','models','search','assets','analyses','formatPresets','publicationBatches'] as const;
export type RecordKind = (typeof recordKinds)[number];
export type RecordData = Record<string, unknown>;
export type Actor = { id: string; type: 'owner' | 'agent'; name: string; scopes: string[] };
export type WBRecord = { id: string; kind: RecordKind; data: RecordData; revision: number; createdAt: string; updatedAt: string; secretsConfigured: string[];collectionOrigins?:import('./article-sources-shared').ArticleCollectionSource[];metricInputVerification?:Record<string,import('./metric-input-proof').MetricInputVerification> };
export type WBUser = { id: string; email: string; name: string };
export const isRecordKind = (value: string): value is RecordKind => (recordKinds as readonly string[]).includes(value);
