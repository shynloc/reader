/** Bounded, exact-text review of an AI proposal. No model or persistence calls. */
export type AIChange={id:string;from:number;to:number;before:string;after:string};
export type AIRevision={base:string;proposal:string;changes:AIChange[];coarse:boolean};
const maxCharacters=1_000_000,maxCells=250_000;
const lines=(text:string)=>text.match(/[^\n]*\n|[^\n]+$/g)||[];

export function buildAIRevision(base:string,proposal:string):AIRevision{
  if(base.length>maxCharacters||proposal.length>maxCharacters)throw new Error('提案或正文过长，请选择较短片段进行对照。');
  if(base===proposal)return {base,proposal,changes:[],coarse:false};
  for(const text of [base,proposal]){let count=0;for(let i=0;i<text.length;i++)if(text[i]==='\n'&&++count>20_000)return {base,proposal,changes:[{id:'ai-change-1',from:0,to:base.length,before:base,after:proposal}],coarse:true};}
  const a=lines(base),b=lines(proposal),matches:[number,number][]=[],aOffsets=[0],bOffsets=[0];
  for(const line of a)aOffsets.push(aOffsets.at(-1)!+line.length);
  for(const line of b)bOffsets.push(bOffsets.at(-1)!+line.length);
  let remainingCells=maxCells,coarse=false;
  function align(startA:number,endA:number,startB:number,endB:number,depth=0){
    while(startA<endA&&startB<endB&&a[startA]===b[startB])matches.push([startA++,startB++]);
    const suffix:[number,number][]=[];
    while(startA<endA&&startB<endB&&a[endA-1]===b[endB-1])suffix.push([--endA,--endB]);
    const n=endA-startA,m=endB-startB,cells=(n+1)*(m+1);
    if(n&&m&&cells<=remainingCells){
      remainingCells-=cells;const width=m+1,table=new Uint32Array(cells);
      for(let i=n-1;i>=0;i--)for(let j=m-1;j>=0;j--)table[i*width+j]=a[startA+i]===b[startB+j]?1+table[(i+1)*width+j+1]:Math.max(table[(i+1)*width+j],table[i*width+j+1]);
      let i=0,j=0;while(i<n&&j<m){if(a[startA+i]===b[startB+j])matches.push([startA+i++,startB+j++]);else if(table[(i+1)*width+j]>=table[i*width+j+1])i++;else j++;}
    }else if(n&&m){
      const uniqueA=new Map<string,number>(),uniqueB=new Map<string,number>();
      for(let i=startA;i<endA;i++)uniqueA.set(a[i],uniqueA.has(a[i])?-1:i);
      for(let j=startB;j<endB;j++)uniqueB.set(b[j],uniqueB.has(b[j])?-1:j);
      const candidates:[number,number][]=[];
      for(const [line,i]of uniqueA){const j=uniqueB.get(line);if(i>=0&&j!==undefined&&j>=0)candidates.push([i,j]);}
      const tails:number[]=[],previous=new Int32Array(candidates.length).fill(-1);
      for(let k=0;k<candidates.length;k++){let lo=0,hi=tails.length;while(lo<hi){const mid=(lo+hi)>>1;if(candidates[tails[mid]][1]<candidates[k][1])lo=mid+1;else hi=mid;}if(lo)previous[k]=tails[lo-1];tails[lo]=k;}
      const anchors:[number,number][]=[];let k=tails.at(-1)??-1;while(k>=0){anchors.push(candidates[k]);k=previous[k];}anchors.reverse();
      if(anchors.length&&depth<12){let i=startA,j=startB;for(const [anchorA,anchorB]of anchors){align(i,anchorA,j,anchorB,depth+1);matches.push([anchorA,anchorB]);i=anchorA+1;j=anchorB+1;}align(i,endA,j,endB,depth+1);}
      else coarse=true;
    }
    matches.push(...suffix.reverse());
  }
  align(0,a.length,0,b.length);
  const changes:AIChange[]=[];let oldLine=0,newLine=0;
  for(const [sameA,sameB]of [...matches,[a.length,b.length] as [number,number]]){
    if(oldLine<sameA||newLine<sameB){const from=aOffsets[oldLine],to=aOffsets[sameA];changes.push({id:'ai-change-'+(changes.length+1),from,to,before:base.slice(from,to),after:proposal.slice(bOffsets[newLine],bOffsets[sameB])});}
    oldLine=sameA+1;newLine=sameB+1;
  }
  return {base,proposal,changes,coarse};
}

export function applyAIRevision(current:string,revision:AIRevision,selectedIds:readonly string[]):string{
  if(current!==revision.base)throw new Error('正文在预览后已有变化，请先重新对照当前正文。');
  const selected=new Set(selectedIds),known=new Set(revision.changes.map(change=>change.id));
  if([...selected].some(id=>!known.has(id)))throw new Error('所选变更已失效，请重新选择。');
  let result='',cursor=0;
  for(const change of revision.changes){if(!selected.has(change.id))continue;result+=current.slice(cursor,change.from)+change.after;cursor=change.to;}
  return result+current.slice(cursor);
}
