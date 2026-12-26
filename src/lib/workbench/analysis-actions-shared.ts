export const analysisActionTargets=['topic','project','task'] as const;
export type AnalysisActionTarget=typeof analysisActionTargets[number];
export const analysisActionLabels:Record<AnalysisActionTarget,string>={topic:'新选题',project:'续篇创作项目',task:'账号运营待办'};
