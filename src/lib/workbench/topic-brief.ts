type Data=Record<string,unknown>;
type TopicRecord={id:string;revision:number;data:Data};
export const topicBriefFields=[
  {key:'contentFormat',label:'拟用内容形式',maximum:200},
  {key:'recommendationReason',label:'推荐理由／Agent建议',maximum:6000},
  {key:'timeliness',label:'时效与适用条件',maximum:2000},
  {key:'missingMaterials',label:'缺失材料／待核实事项',maximum:6000},
  {key:'userViewpoint',label:'用户观点与表达要求',maximum:6000},
] as const;
export type TopicBriefKey=typeof topicBriefFields[number]['key'];
export type TopicBriefValues=Record<TopicBriefKey,string>;
const has=(data:Data,key:string)=>Object.prototype.hasOwnProperty.call(data,key);
const string=(value:unknown)=>typeof value==='string'?value:'';
const clone=(value:unknown)=>value===undefined?undefined:JSON.parse(JSON.stringify(value)) as unknown;
const editable=(value:unknown):string=>typeof value==='string'?value:Array.isArray(value)&&value.every(item=>typeof item==='string')?value.join('\n'):value===null||value===undefined?'':JSON.stringify(value,null,2);

/** Text previews of older arrays/objects must not silently rewrite their shape. */
export function topicBriefValues(data:Data):TopicBriefValues{
  return Object.fromEntries(topicBriefFields.map(({key})=>[key,editable(data[key])])) as TopicBriefValues;
}
export function topicBriefPatch(values:TopicBriefValues,previous:Data={}):Data{
  const result:Data={},before=topicBriefValues(previous);
  for(const {key,label,maximum}of topicBriefFields){
    if(values[key]===before[key])continue;
    if(typeof values[key]!=='string'||values[key].length>maximum)throw new Error(label+'最多'+maximum+'字。');
    result[key]=values[key].trim();
  }
  return result;
}

/** Build an explicit, bounded material pack; a recommendation is never relabelled as fact. */
export function buildTopicProjectContext(topic:TopicRecord,articles:TopicRecord[]){
  const data=topic.data,brief=topicBriefValues(data),blocks:string[]=[],truncatedSections:string[]=[];
  const LIMIT=23700,marker='\n[本节仅带入节选；完整资料请按来源记录与修订核对]';let remaining=LIMIT;
  const append=(label:string,value:string)=>{
    if(!value.trim())return;
    const block=label+'\n'+value,separator=blocks.length?'\n\n':'';
    if(block.length+separator.length<=remaining){blocks.push(block);remaining-=block.length+separator.length;return;}
    truncatedSections.push(label);
    const available=remaining-separator.length-label.length-1-marker.length;
    if(available>0){blocks.push(label+'\n'+value.slice(0,available)+marker);remaining=0;}
  };
  append('选题目标（编辑要求，不是来源事实）',[
    string(data.title)&&'选题：'+string(data.title),string(data.angle)&&'切入角度：'+string(data.angle),
    string(data.audience)&&'目标受众：'+string(data.audience),brief.contentFormat&&'拟用形式：'+brief.contentFormat,
    brief.timeliness&&'时效与适用条件：'+brief.timeliness,
  ].filter(Boolean).join('\n'));
  append('推荐理由／Agent建议（推荐判断，未经事实核验）',brief.recommendationReason);
  append('用户观点与表达要求（用户判断，与原文事实分开）',brief.userViewpoint);
  append('缺失材料／待核实事项（尚未获得或证实，不得补造）',brief.missingMaterials);
  if(data.requiresMaterials===true)append('原记录的材料提醒','原选题已标记需要补充真实案例／材料；本次建立项目保留此提醒，不代表材料已经补齐。');
  append('原始来源与历史材料（原记录保留，不代表已核实）',string(data.source));
  append('原记录的依据说明（保持原分级，不提升可信度）',[string(data.evidenceGrade),string(data.evidenceNote)].filter(Boolean).join(' · '));
  if(has(data,'sourceSnapshot'))append('加入选题时的来源快照（历史摘录，不是新增核实）',editable(data.sourceSnapshot));
  const ids=Array.isArray(data.articleIds)?[...new Set(data.articleIds.filter((id):id is string=>typeof id==='string'))]:[];
  const materials=ids.flatMap(id=>{const item=articles.find(article=>article.id===id);return item?[item]:[];});
  for(const [index,article]of materials.entries()){
    const material=article.data,body=string(material.content)||string(material.body)||string(material.summary)||string(material.note);
    append('阅读素材 '+(index+1)+'（原文／已收录摘要，未经自动核实）',[
      '记录：'+article.id+' · 修订 '+article.revision,
      string(material.title)&&'标题：'+string(material.title),string(material.source)&&'来源：'+string(material.source),
      string(material.url)&&'原文链接：'+string(material.url),string(material.publishedAt)&&'原文日期：'+string(material.publishedAt),
      body&&'收录内容：\n'+body,
    ].filter(Boolean).join('\n'));
  }
  const missingArticleIds=ids.filter(id=>!materials.some(article=>article.id===id));
  if(missingArticleIds.length)append('尚未载入的关联材料','以下关联记录未载入，不能假定已阅读全文：'+missingArticleIds.join('、'));
  const snapshot:Data={topicId:topic.id,topicRevision:topic.revision,articles:materials.map(article=>({id:article.id,revision:article.revision,title:string(article.data.title).slice(0,1000)||null,url:string(article.data.url).slice(0,4000)||null,summary:string(article.data.summary).slice(0,1200)||null,summaryTruncated:string(article.data.summary).length>1200,publishedAt:article.data.publishedAt??null})),missingArticleIds};
  for(const key of ['angle','audience','source',...topicBriefFields.map(field=>field.key),'origin','requiresMaterials','evidenceGrade','evidenceNote','sourceDate','sourceSnapshot','analysisId'])if(has(data,key))snapshot[key]=clone(data[key]);
  // Large historical snapshots remain retrievable by topic ID/revision, rather
  // than being duplicated past the record limit in a new project.
  const omittedSnapshotFields:string[]=[];
  for(const key of Object.keys(snapshot))if(key!=='articles'&&(JSON.stringify(snapshot[key])||'').length>40000){delete snapshot[key];omittedSnapshotFields.push(key);}
  if(JSON.stringify(snapshot).length>180000){snapshot.articles=materials.map(article=>({id:article.id,revision:article.revision,title:string(article.data.title).slice(0,500),summaryOmitted:true}));omittedSnapshotFields.push('articles.extendedMetadata');}
  snapshot.contextTruncated=truncatedSections.length>0;snapshot.truncatedSections=truncatedSections;
  if(omittedSnapshotFields.length)snapshot.omittedSnapshotFields=omittedSnapshotFields;
  const notice=truncatedSections.length||omittedSnapshotFields.length?'\n\n[资料包或快照已按长度节选；未包含内容不能当作已读取。完整材料保留在选题 '+topic.id+' 修订 '+topic.revision+' 及关联来源记录中。]':'';
  return {context:blocks.join('\n\n')+notice,contextSnapshot:snapshot};
}
