import { Move, RotateCw } from 'lucide-react';
import { useEffect, useMemo, useRef, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import type { Vector3 } from '../../core/types';
import type { ScreenPoint } from '../../modeling/contracts';
import {
  cubeRigidPoint, gridRigidCenterAngstrom, rotateCubeRigidPose, translateCubeRigidPose, type CubeRigidPose,
} from '../../results/grid-processing/grid-rigid';
import type { GridPlane } from '../../results/grid-processing/sampling-geometry';
import type { RenderAdapter } from '../modeling/render/adapter';
import { add, planeDelta, scale } from '../modeling/render/geometry';
import { createLatestMoveScheduler } from '../modeling/viewport-move-scheduler';
import { gridRotationDrag, gridRotationOrbit } from './grid-sampling-drag';
import { gridNormalDrag, type GridViewportDragPhase } from './grid-view';
import type { GridRigidOverlayState, GridRigidSettings } from './grid-rigid-settings';
import './grid-rigid.css';

type Axis = 0|1|2;
const axes = [0,1,2] as const;
const xyz = ['X','Y','Z'] as const;
const unit: [Vector3,Vector3,Vector3] = [[1,0,0],[0,1,0],[0,0,1]];
type Handle = {kind:'translate'} | {kind:'axis'|'rotate';axis:Axis};
type RotateGuide = { plane:GridPlane; points:ScreenPoint[]; position:ScreenPoint };
type PointerSample = { screen:ScreenPoint; phase:'preview'|'commit' };
type Adapter = Pick<RenderAdapter,'project'|'plane'>;
interface Shape { center:Vector3; inPlane:ScreenPoint; translation:ScreenPoint[]; rings:RotateGuide[] }

function configureShape(state:GridRigidOverlayState, adapter:Adapter): Shape {
  const {moving,settings}=state;
  const center=cubeRigidPoint(settings.pose,gridRigidCenterAngstrom(moving));
  const inPlane=adapter.project(center), view=adapter.plane(center);
  const angstromPerPixel=Math.max(Math.hypot(...planeDelta(view,1,0)),Math.hypot(...planeDelta(view,0,1)));
  const separation=(a:ScreenPoint,b:ScreenPoint)=>Math.hypot(a.x-b.x,a.y-b.y);
  const translation:ScreenPoint[]=[];
  for (const i of axes) {
    const end=adapter.project(add(center,scale(unit[i],angstromPerPixel*(28+5*i))));
    if (separation(end,inPlane)<23 || translation.some(point=>separation(point,end)<23)) {
      translation.push({x:inPlane.x+[-28,28,0][i],y:inPlane.y+[0,0,-28][i]});
    } else translation.push(end);
  }
  const occupied=[inPlane,...translation];
  const rings=axes.map(i=>{
    const radius=(50+i*14)*angstromPerPixel;
    const halfAxis=scale(unit[i],radius/3);
    const plane:GridPlane={center,normal:unit[(i+2)%3],offset:0,width:radius/.55,height:radius/.55,pitch:angstromPerPixel,
      rotationAxis:[add(center,scale(halfAxis,-1)),add(center,halfAxis)],angle:0};
    const orbit=gridRotationOrbit(plane)!;
    const points=Array.from({length:49},(_,index)=>adapter.project(orbit.point(index*7.5)));
    const angles=[-2.4,-.65,1.55];
    const ideal={x:inPlane.x+Math.cos(angles[i])*(50+i*14),y:inPlane.y+Math.sin(angles[i])*(50+i*14)};
    const choices=points.slice(0,-1).sort((a,b)=>separation(a,ideal)-separation(b,ideal));
    const position=choices.find(a=>occupied.every(b=>separation(a,b)>=25))??choices[0];
    occupied.push(position);
    return {plane:{...plane,angle:7.5*points.indexOf(position)},points,position};
  });
  return {center,inPlane,translation,rings};
}

export default function GridRigidOverlay({state,adapter,viewport}: {state:GridRigidOverlayState;adapter:Adapter;viewport:HTMLElement}) {
  const latest=useRef(state);latest.current=state;
  const current=useRef<{
    target:HTMLButtonElement;id:number;origin:ScreenPoint;initial:GridRigidSettings;moving:SurfaceScalarFieldKey;
    reference?:SurfaceScalarFieldKey;moved:boolean;update(dx:number,dy:number):GridRigidSettings;
    last?:{screen:ScreenPoint;settings:GridRigidSettings};
  }>(undefined);
  const window=viewport.ownerDocument.defaultView;
  const scheduler=useMemo(()=>window&&createLatestMoveScheduler<PointerSample>(
    callback=>window.requestAnimationFrame(callback),id=>window.cancelAnimationFrame(id),sample=>advance(sample),
  ),[window]);
  let shape:Shape|undefined;
  try {shape=configureShape(state,adapter);}
  catch { /* Projection can be unavailable whilst the viewport is being attached. */ }

  function sameSource(drag:NonNullable<typeof current.current>) {
    return drag.moving===latest.current.moving && drag.reference===latest.current.reference;
  }
  function advance({screen,phase}:PointerSample) {
    const drag=current.current;
    if (!drag || !sameSource(drag) || latest.current.disabled) return;
    const dx=screen.x-drag.origin.x,dy=screen.y-drag.origin.y;
    if (!drag.moved && Math.hypot(dx,dy)<2) return;
    drag.moved=true;
    if (drag.last?.screen.x!==screen.x||drag.last.screen.y!==screen.y) {
      drag.last={screen,settings:drag.update(dx,dy)};
    }
    latest.current.onChange(drag.last.settings,phase);
  }
  function finish(phase:GridViewportDragPhase,screen?:ScreenPoint) {
    const drag=current.current;
    if (!drag) return;
    if (phase==='commit'&&screen) scheduler?.flush({screen,phase});
    scheduler?.cancel();
    current.current=undefined;
    if (drag.target.hasPointerCapture(drag.id)) drag.target.releasePointerCapture(drag.id);
    if (phase==='cancel'&&drag.moved&&sameSource(drag)) latest.current.onChange(drag.initial,'cancel');
  }
  useEffect(()=>{
    const cancel=()=>finish('cancel');
    window?.addEventListener('blur',cancel);
    return ()=>{window?.removeEventListener('blur',cancel);cancel();};
  },[window,scheduler,state.moving,state.reference]);

  function begin(event:ReactPointerEvent<HTMLButtonElement>, handle:Handle) {
    if (state.disabled||event.button!==0||current.current||!shape) return;
    const initial=state.settings,{center,rings}=shape;
    const origin={x:event.clientX,y:event.clientY};
    let compute:(dx:number,dy:number)=>CubeRigidPose;
    try {
      if (handle.kind==='rotate') {
        const plane=rings[handle.axis].plane;
        const steer=gridRotationDrag(plane,adapter.project,origin),start=plane.angle??0;
        compute=(dx,dy)=>rotateCubeRigidPose(initial.pose,unit[handle.axis],(steer(dx,dy).angle??start)-start,center);
      } else if (handle.kind==='axis') {
        const direction=unit[handle.axis], distance=gridNormalDrag(center,direction,adapter.project,adapter.plane);
        compute=(dx,dy)=>translateCubeRigidPose(initial.pose,scale(direction,distance(dx,dy)));
      } else {
        const plane=adapter.plane(center);
        compute=(dx,dy)=>translateCubeRigidPose(initial.pose,planeDelta(plane,dx,dy));
      }
      const target=event.currentTarget;
      target.setPointerCapture(event.pointerId);
      event.preventDefault();event.stopPropagation();
      target.focus({preventScroll:true});
      current.current={target,id:event.pointerId,origin,initial,moving:state.moving,reference:state.reference,moved:false,
        update(dx,dy) {
          return {...initial,fit:undefined,pose:compute(dx,dy)};
        }};
    } catch { /* The numerical controls remain available for this view. */ }
  }
  if (!shape) return null;
  const bounds=viewport.getBoundingClientRect();
  const local = (point:ScreenPoint)=>({x:point.x-bounds.left,y:point.y-bounds.top});
  const coords=(point:ScreenPoint)=>{const {x,y}=local(point);return x+','+y;};
  const position=(point:ScreenPoint)=>{const {x,y}=local(point);return {left:x,top:y};};
  function button(handle:Handle,screen:ScreenPoint,label:string,symbol:ReactNode,key:string) {
    return <button key={key} type="button" className="grid-view-handle grid-rigid-handle" style={position(screen)}
      data-testid={'grid-rigid-'+key} data-axis={handle.kind==='translate'?undefined:xyz[handle.axis]}
      aria-label={label} title={label} disabled={state.disabled}
      onPointerDown={event=>begin(event,handle)}
      onPointerMove={event=>{
        if (current.current?.id!==event.pointerId) return;
        event.stopPropagation();scheduler?.schedule({screen:{x:event.clientX,y:event.clientY},phase:'preview'});
      }}
      onPointerUp={event=>{
        if (current.current?.id!==event.pointerId) return;
        event.stopPropagation();finish('commit',{x:event.clientX,y:event.clientY});
      }}
      onLostPointerCapture={()=>finish('cancel')} onPointerCancel={()=>finish('cancel')}>{symbol}</button>;
  }
  return <div className="grid-view-overlay grid-rigid-viewport" aria-label="CUB 几何变换预览">
    <svg className="grid-view-drag-guides" width="100%" height="100%" aria-hidden="true">
      {shape.rings.map(({points},i)=><polyline key={i} className="grid-rigid-ring" data-axis={xyz[i]} points={points.map(coords).join(' ')}/>)}
      {shape.translation.map((endpoint,i)=><polyline key={i} className="grid-rigid-axis" data-axis={xyz[i]}
        points={[shape.inPlane,endpoint].map(coords).join(' ')}/>)}
    </svg>
    {button({kind:'translate'},shape.inPlane,'拖动 CUB 平移',<Move size={15}/>,'translate')}
    {shape.translation.map((point,index)=>button({kind:'axis',axis:index as Axis},point,'沿 '+xyz[index]+' 平移 CUB',xyz[index],'translate-'+xyz[index]))}
    {shape.rings.map(({position:point},index)=>button({kind:'rotate',axis:index as Axis},point,'绕 '+xyz[index]+' 旋转 CUB',
      <><RotateCw size={12}/>{xyz[index]}</>,'rotate-'+xyz[index]))}
  </div>;
}

type SurfaceScalarFieldKey = GridRigidOverlayState['moving'];
