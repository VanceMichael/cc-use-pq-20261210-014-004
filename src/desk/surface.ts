import type { Assembly } from './assembly.js';
import { LAYERS, type Layer } from './intake.js';

interface Window {
  x:number;
  y:number;
  width:number;
  height:number;
}

interface VisibleRun {
  from:number;
  until:number;
  cover: {layer:Layer; id:number; origin:string} | null;
}

interface SurfaceStrip {
  top:number;
  bottom:number;
  spans:VisibleRun[];
}

interface Clipped extends Window {
  layer:Layer;
  id:number;
  origin:string;
}

const MAX_CELLS=20_000;

function requireWindow(area:Window) {
  if (![area.x,area.y,area.width,area.height].every(Number.isInteger)
      || area.x<0 || area.y<0 || area.width<1 || area.height<1
      || area.x+area.width>2048 || area.y+area.height>2048) {
    throw new RangeError('展贴查询区域不合法');
  }
}

function points(values:number[]) {
  return [...new Set(values)].sort((a,b)=>a-b);
}

function clip(area:Window, item:Assembly['placements'][number]):Clipped | undefined {
  const x=Math.max(area.x,item.x);
  const y=Math.max(area.y,item.y);
  const right=Math.min(area.x+area.width,item.x+item.width);
  const bottom=Math.min(area.y+area.height,item.y+item.height);
  return x<right && y<bottom?{x,y,width:right-x,height:bottom-y,layer:item.layer,id:item.id,origin:item.origin}:undefined;
}

function horizontal(tiles:Clipped[], span:Window):VisibleRun[] {
  const edges=points([span.x,span.x+span.width,...tiles.flatMap(p=>[p.x,p.x+p.width])]);
  const strips:VisibleRun[]=[];
  for (let j=1;j<edges.length;j++) {
    const from=edges[j-1]!;
    const until=edges[j]!;
    const piece=tiles.find(p=>p.x<=from && p.x+p.width>=until);
    const cover=piece?{layer:piece.layer,id:piece.id,origin:piece.origin}:null;
    const last=strips.at(-1);
    if (last && last.cover?.id===cover?.id && last.cover?.layer===cover?.layer) {
      last.until=until;
    } else {
      strips.push({from,until,cover});
    }
  }
  return strips;
}

export function surveySurface(plan:Assembly,area:Window) {
  requireWindow(area);
  const geometry=plan.placements.flatMap(item=>{
    const overlap=clip(area,item);
    return overlap?[overlap]:[];
  }).sort((a,b)=>LAYERS.indexOf(b.layer)-LAYERS.indexOf(a.layer)||a.id-b.id);
  const levels=points([area.y,area.y+area.height,...geometry.flatMap(p=>[p.y,p.y+p.height])]);
  const strips:SurfaceStrip[]=[];
  const tally=new Map<string,{layer:Layer; id:number; origin:string; area:number}>();
  let bare=0, inspected=0;
  for (let i=1;i<levels.length;i++) {
    const top=levels[i-1]!;
    const bottom=levels[i]!;
    const selected=geometry.filter(p=>p.y<=top && p.y+p.height>=bottom);
    const spans=horizontal(selected,area);
    inspected+=spans.length;
    if (inspected>MAX_CELLS) {
      throw new RangeError('展贴查验区间过于复杂');
    }
    for (const s of spans) {
      const square=(bottom-top)*(s.until-s.from);
      if (!s.cover) {
        bare+=square;
      } else {
        const label=s.cover.layer+'/'+s.cover.id;
        const current=tally.get(label)??{...s.cover,area:0};
        current.area+=square;
        tally.set(label,current);
      }
    }
    strips.push({top,bottom,spans});
  }
  const visible=[...tally.values()].sort((a,b)=>a.layer.localeCompare(b.layer,'en') || a.id-b.id);
  return {edition:plan.edition,area,bare,visible,strips};
}

export function pickSurface(plan:Assembly,x:number,y:number) {
  const result=surveySurface(plan,{x,y,width:1,height:1});
  const visible=result.visible[0]??null;
  const under=plan.placements.filter(p=>p.x<=x && p.x+p.width>x && p.y<=y && p.y+p.height>y)
    .filter(p=>!visible || p.layer!==visible.layer || p.id!==visible.id)
    .map(p=>({layer:p.layer,id:p.id,origin:p.origin}));
  return {point:{x,y},visible,under};
}
