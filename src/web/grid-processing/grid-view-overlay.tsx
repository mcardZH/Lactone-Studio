import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import type { Vector3 } from '../../core/types';
import type { ScreenPoint } from '../../modeling/contracts';
import type { RenderAdapter } from '../modeling/render/adapter';
import { convertGridPosition } from '../../results/grid-processing/grid-geometry';
import { gridPlaneFrame, gridPlaneRanges, gridPlaneWindowCenter, normalizeGridAngle, planeLocation } from '../../results/grid-processing/sampling-geometry';
import { add, scale } from '../modeling/render/geometry';
import {
  GRID_SNAP_ROTATION, GRID_SNAP_TRANSLATION, createGridLineSnap, createGridScalarSnap, gridAngleSnapPositions, gridLineMidpoint,
  gridPlaneLayerStep, gridPlaneSnapPositions, gridPlaneWindowDrag, gridRotationDrag, gridRotationOrbit, gridThicknessLayerStep, makeGridSnapAtoms,
  type GridSnapTarget, type GridSnapTrial,
} from './grid-sampling-drag';
import { createLatestMoveScheduler } from '../modeling/viewport-move-scheduler';
import { gridLineDrag, gridNormalDrag, gridPlaneDrag, type GridViewportDragPhase, type GridViewportScene } from './grid-view';
import type { GridPlane } from '../../results/grid-processing/sampling-geometry';
import GridRigidOverlay from './grid-rigid-overlay';
import './grid-view-overlay.css';

type Handle = 'plane' | 'window' | 'rotation' | 'line' | 'thickness-start' | 'thickness-end';
type DragUpdate = ((dx:number,dy:number,phase:GridViewportDragPhase)=>void) & {track?(dx:number,dy:number):void};
type SnapFeedback = {phase:GridSnapTrial<unknown>['phase'];target:GridSnapTarget};
function thicknessPosition(plane:GridPlane,index:0|1,offset:number) {
  const frame=gridPlaneFrame(plane), {x,y}=gridPlaneRanges(plane);
  const at=planeLocation(frame,x[0]+(index===0?.26:.74)*(x[1]-x[0]),y[0]+.26*(y[1]-y[0]));
  return add(convertGridPosition(at,plane.coordinateUnit??'angstrom','angstrom'),scale(frame.normal,offset));
}

function dragTransition<T>(initial:T,resolve:(dx:number,dy:number,phase:GridViewportDragPhase)=>T,
  publish:(value:T,phase:GridViewportDragPhase)=>void,track?:DragUpdate['track']):DragUpdate {
  let preview:{dx:number;dy:number;value:T}|undefined;
  const update:DragUpdate=(dx,dy,phase)=>{
    const value = phase === 'cancel' ? initial :
      phase === 'commit' && preview?.dx === dx && preview.dy === dy ? preview.value : resolve(dx,dy,phase);
    if (phase === 'preview') preview={dx,dy,value};
    publish(value,phase);
  };
  update.track=track;
  return update;
}
interface GridViewOverlayProps {
  scene: GridViewportScene;
  adapter: Pick<RenderAdapter, 'project' | 'plane'>;
  viewport: HTMLElement | null;
}

export default function GridViewOverlay(props: GridViewOverlayProps) {
  const { scene, adapter, viewport } = props;
  const [feedback,setFeedback] = useState<SnapFeedback>();
  const current = useRef(props);
  current.current = props;
  const gesture = useRef<{
    target: HTMLButtonElement; pointerId: number; contextKey: string; origin: ScreenPoint; update: DragUpdate; moved: boolean;
  } | null>(null);
  const linePick = useRef<{pointerId:number;start:ScreenPoint;contextKey:string} | undefined>(undefined);
  const frameHost = viewport?.ownerDocument.defaultView;
  const scheduler = useRef<ReturnType<typeof createLatestMoveScheduler<ScreenPoint>> | null>(null);
  if (!scheduler.current && frameHost) scheduler.current = createLatestMoveScheduler(
    callback => frameHost.requestAnimationFrame(callback), id => frameHost.cancelAnimationFrame(id),
    screen => advance(screen, 'preview'),
  );

  function advance(screen: ScreenPoint, phase: GridViewportDragPhase) {
    const drag = gesture.current;
    if (!drag || drag.contextKey !== current.current.scene.contextKey) return;
    const dx = screen.x - drag.origin.x, dy = screen.y - drag.origin.y;
    if (!drag.moved && Math.hypot(dx, dy) < 2) return;
    drag.moved = true;
    drag.update(dx, dy, phase);
  }

  function finish(cancel: boolean) {
    scheduler.current?.cancel();
    setFeedback(undefined);
    const drag = gesture.current;
    if (!drag) return;
    gesture.current = null;
    if (drag.target.hasPointerCapture(drag.pointerId)) drag.target.releasePointerCapture(drag.pointerId);
    if (cancel && drag.moved && drag.contextKey === current.current.scene.contextKey) drag.update(0, 0, 'cancel');
  }

  useEffect(() => {
    const blur = () => {linePick.current=undefined;finish(true);};
    frameHost?.addEventListener('blur', blur);
    return () => { frameHost?.removeEventListener('blur', blur); finish(true); };
  }, [frameHost, scene.contextKey, scene.documentId, scene.geometryRevision]);

  function updateFor(handle: Handle,pointer:ScreenPoint,snapping:boolean): DragUpdate | null {
    const { scene: owner, adapter: render } = current.current;
    const snapAtoms = snapping && owner.snap?.mode==='atom' && (handle==='line' || handle==='plane' || handle==='rotation')
      ? makeGridSnapAtoms(owner.snap.atoms,render.project) : undefined;
    const publish = <T,>(trial:GridSnapTrial<T>,phase:GridViewportDragPhase) => {
      if (phase === 'preview') setFeedback(trial.target ? {phase:trial.phase,target:trial.target} : undefined);
      return trial.value;
    };
    if ((handle==='thickness-start'||handle==='thickness-end')&&owner.plane&&owner.planeThickness&&owner.onThicknessChange) {
      const {plane,planeThickness}=owner, index=handle==='thickness-start'?0:1;
      const {normal}=gridPlaneFrame(plane);
      const at=gridNormalDrag(thicknessPosition(plane,index,planeThickness[index]),normal,render.project,render.plane);
      let last=planeThickness;
      const valueAt=(dx:number,dy:number)=>{
        const next=planeThickness[index]+at(dx,dy);
        if(index===0?next<planeThickness[1]:next>planeThickness[0])last=index===0?[next,planeThickness[1]]:[planeThickness[0],next];
        return last;
      };
      return dragTransition(planeThickness,valueAt,(value,phase)=>current.current.scene.onThicknessChange?.(value,phase),valueAt);
    }
    if (owner.plane && owner.onPlaneChange) {
      const plane = owner.plane;
      if (handle === 'window') {
        const valueAt = gridPlaneWindowDrag(plane,render.plane);
        return dragTransition(plane,valueAt,(value,phase)=>current.current.scene.onPlaneChange?.(value,phase));
      }
      if (handle === 'rotation' && plane.rotationAxis) {
        const valueAt = gridRotationDrag(plane,render.project,pointer);
        const snap=snapAtoms ? createGridScalarSnap(gridAngleSnapPositions(plane,snapAtoms),1,GRID_SNAP_ROTATION,180,plane.angle??0) : undefined;
        let newest:{dx:number;dy:number;raw:GridPlane;trial?:GridSnapTrial<number>}|undefined;
        let crossed:GridSnapTrial<number>|undefined;
        function track(dx:number,dy:number) {
          if(newest?.dx===dx&&newest.dy===dy)return newest;
          const raw=valueAt(dx,dy),trial=snap?.(raw.angle??0);
          if(trial?.phase==='snap')crossed=trial;
          return newest={dx,dy,raw,trial};
        }
        return dragTransition(plane,(dx,dy,phase)=>{
          const {raw,trial}=track(dx,dy);
          const displayed=trial?.phase==='snap'?trial:crossed??trial;
          crossed=undefined;
          return {...raw,angle:normalizeGridAngle(displayed?publish(displayed,phase):raw.angle??0)};
        },(value,phase)=>current.current.scene.onPlaneChange?.(value,phase),track);
      }
      if (handle === 'plane' && !plane.rotationAxis) {
        const valueAt = gridPlaneDrag(plane,render.project,render.plane);
        const offsetPerPixel = Math.hypot(valueAt(1,0).offset-plane.offset,valueAt(0,1).offset-plane.offset);
        const snap=snapAtoms ? createGridScalarSnap(gridPlaneSnapPositions(plane,snapAtoms),offsetPerPixel,GRID_SNAP_TRANSLATION,plane.offset) : undefined;
        return dragTransition(plane,(dx,dy,phase)=>{
          const raw = valueAt(dx,dy);
          return snap ? {...raw,offset:publish(snap(raw.offset),phase)} : raw;
        },(value,phase)=>current.current.scene.onPlaneChange?.(value,phase));
      }
    }
    if (handle==='line' && owner.line && owner.onLineChange) {
      const line = owner.line;
      const valueAt = gridLineDrag(line, render.plane);
      const emit=(value:[Vector3,Vector3],phase:GridViewportDragPhase)=>current.current.scene.onLineChange?.(value,phase);
      const initial:[Vector3,Vector3]=[...line];
      if (!snapAtoms?.length) return dragTransition(initial,valueAt,emit);
      const snap=createGridLineSnap(snapAtoms,render.project,line);
      let latest:{dx:number;dy:number;trial:ReturnType<typeof snap>['trial']}|undefined;
      let contact:ReturnType<typeof snap>['contact'];
      const track=(dx:number,dy:number)=>{
        if (latest?.dx===dx&&latest.dy===dy) return latest.trial;
        const sample=snap(valueAt(dx,dy));
        if (sample.contact) contact=sample.contact;
        latest={dx,dy,trial:sample.trial};
        return sample.trial;
      };
      const update:DragUpdate=(dx,dy,phase)=>{
        if (phase==='cancel') {emit(initial,phase);return;}
        const trial=track(dx,dy);
        const showContact=phase==='preview' && trial.phase!=='snap' &&
          (trial.phase==='free' || contact?.target?.key===trial.target?.key);
        const displayed=showContact ? contact??trial : trial;
        contact=undefined;
        emit(publish(displayed,phase),phase);
      };
      update.track=track;
      return update;
    }
    return null;
  }
  function start(event: ReactPointerEvent<HTMLButtonElement>, handle: Handle) {
    if (event.button !== 0 || gesture.current) return;
    let update: DragUpdate | null;
    try { update = updateFor(handle,{x:event.clientX,y:event.clientY},true); } catch { return; }
    if (!update) return;
    event.preventDefault(); event.stopPropagation();
    event.currentTarget.focus({preventScroll:true});
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = { target: event.currentTarget, pointerId: event.pointerId, contextKey: scene.contextKey,
      origin: { x: event.clientX, y: event.clientY }, update, moved: false };
  }

  if (!viewport || scene.atomCapture) return null;
  if (scene.rigid) return <GridRigidOverlay key={scene.contextKey} state={scene.rigid} adapter={adapter} viewport={viewport}/>;
  const bounds = viewport.getBoundingClientRect();
  const handles: { key: Handle; position: Vector3; label: string; symbol?: string }[] = [];
  let rotationGuide:{orbit:ScreenPoint[];axis:readonly [ScreenPoint,ScreenPoint]}|undefined;
  if (scene.plane && scene.onPlaneChange) {
    try {
      const plane = scene.plane, frame = gridPlaneFrame(plane), {x,y}=gridPlaneRanges(plane);
      const toAngstrom = (position:Vector3)=>convertGridPosition(position,plane.coordinateUnit ?? 'angstrom','angstrom');
      const orbit = gridRotationOrbit(plane);
      if (orbit) {
        handles.push({key:'rotation',position:orbit.point(plane.angle ?? 0),label:'绕化学键旋转平面',symbol:'↻'});
        rotationGuide = {orbit:Array.from({length:49},(_,i)=>adapter.project(orbit.point(i*360/48))),
          axis:[adapter.project(orbit.axis[0]),adapter.project(orbit.axis[1])]};
      } else {
        handles.push({key:'plane',position:toAngstrom(gridPlaneWindowCenter(plane)),label:'拖动平面法向偏移',symbol:'↕'});
      }
      if (!scene.planeSlideOnly) handles.push({key:'window',position:toAngstrom(planeLocation(frame,x[0]+.78*(x[1]-x[0]),y[0]+.72*(y[1]-y[0]))),
        label:'在面内移动采样窗',symbol:'✥'});
      if(scene.planeThickness&&scene.onThicknessChange){
        handles.push({key:'thickness-start',position:thicknessPosition(plane,0,scene.planeThickness[0]),label:'拖动投影厚度起点',symbol:'↕'},
          {key:'thickness-end',position:thicknessPosition(plane,1,scene.planeThickness[1]),label:'拖动投影厚度终点',symbol:'↕'});
      }
    } catch { /* Invalid geometry is explained beside the native scene. */ }
  }
  if (scene.line && scene.onLineChange) {
    handles.push(
      { key: 'line', position: gridLineMidpoint(scene.line), label: '拖动取样直线', symbol: '↔' },
    );
  }
  if (!handles.length && !scene.lineSample && !scene.onLineSampleChange) return null;
  const point = (screen:ScreenPoint)=>({x:screen.x-bounds.left,y:screen.y-bounds.top});
  const coords = (screen:ScreenPoint)=>{const at=point(screen);return at.x+','+at.y;};
  const mark = feedback?.target.mark && point(feedback.target.mark);
  const project = (position:Vector3)=>{
    try{return point(adapter.project(position));}
    catch{return undefined;}
  };
  const sample = scene.lineSample && project(scene.lineSample);
  const projectedLine=scene.line && scene.onLineSampleChange && scene.line.map(project);
  const line=projectedLine?.[0]&&projectedLine[1]?[projectedLine[0],projectedLine[1]]:undefined;
  return <div className="grid-view-overlay" aria-label="格点取样位置">
    {(rotationGuide || feedback || sample || line) && <svg className="grid-view-drag-guides" width="100%" height="100%" aria-hidden="true">
      {rotationGuide && <>
        <polyline className="grid-view-rotation-orbit" points={rotationGuide.orbit.map(coords).join(' ')}/>
        <polyline className="grid-view-rotation-axis" points={rotationGuide.axis.map(coords).join(' ')}/>
      </>}
      {feedback && mark && <g className="grid-view-snap-target" data-snap-phase={feedback.phase} data-snap-target={feedback.target.key}>
        <circle cx={mark.x} cy={mark.y} r={10}/>
        <text x={mark.x+13} y={mark.y-11}>{feedback.target.label}</text>
      </g>}
      {line&&<line className="grid-view-line-pick" x1={line[0].x} y1={line[0].y} x2={line[1].x} y2={line[1].y}
        onPointerDown={event=>{
          if(event.button!==0||gesture.current)return;
          event.stopPropagation();
          linePick.current={pointerId:event.pointerId,start:{x:event.clientX,y:event.clientY},contextKey:scene.contextKey};
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerCancel={()=>{linePick.current=undefined;}} onLostPointerCapture={()=>{linePick.current=undefined;}}
        onPointerUp={event=>{
          const own=linePick.current;
          linePick.current=undefined;
          if(!own||own.pointerId!==event.pointerId||own.contextKey!==scene.contextKey)return;
          event.stopPropagation();
          const cursor={x:event.clientX,y:event.clientY};
          if(Math.hypot(cursor.x-own.start.x,cursor.y-own.start.y)>=4)return;
          const p=point(cursor), [a,b]=line, dx=b.x-a.x,dy=b.y-a.y;
          const denominator=dx*dx+dy*dy;
          if(denominator>=1)scene.onLineSampleChange?.(Math.min(1,Math.max(0,((p.x-a.x)*dx+(p.y-a.y)*dy)/denominator)));
        }}/>}
      {sample&&<circle className="grid-view-line-sample" data-testid="grid-view-line-sample" cx={sample.x} cy={sample.y} r={5}/>}
    </svg>}
    {handles.map(({ key, position, label, symbol }) => {
      let screen: ScreenPoint;
      try { screen = adapter.project(position); } catch { return null; }
      const x = screen.x - bounds.left, y = screen.y - bounds.top;
      const outside = x < 0 || x > bounds.width || y < 0 || y > bounds.height;
      // A view clip must not unmount the active drag's captured endpoint.
      if (outside && gesture.current?.target.dataset.gridHandle !== key) return null;
      const layerKeys=scene.snap?.mode==='atom' && ['plane','rotation','thickness-start','thickness-end'].includes(key);
      return <button key={key} type="button" className="grid-view-handle" style={{ left: x, top: y }}
        data-grid-handle={key} data-testid={`grid-view-${key}-handle`} aria-label={label}
        aria-keyshortcuts={layerKeys ? 'ArrowUp ArrowDown' : undefined} title={layerKeys ? label+' · ↑/↓ 切换相邻原子层' : label}
        onPointerDown={event => start(event, key)}
        onPointerMove={event => {
          const drag=gesture.current;
          if (drag?.pointerId !== event.pointerId || drag.contextKey!==current.current.scene.contextKey) return;
          event.preventDefault(); event.stopPropagation();
          const screen = { x: event.clientX, y: event.clientY };
          if(drag.update.track) {
            // Only path-dependent geometry consumes intermediate native points.
            // The viewport and chart still publish the newest state once per frame.
            for(const sample of event.nativeEvent.getCoalescedEvents?.()??[])
              drag.update.track(sample.clientX-drag.origin.x,sample.clientY-drag.origin.y);
            drag.update.track(screen.x-drag.origin.x,screen.y-drag.origin.y);
          }
          if (scheduler.current) scheduler.current.schedule(screen); else advance(screen, 'preview');
        }}
        onPointerUp={event => {
          if (gesture.current?.pointerId !== event.pointerId) return;
          event.preventDefault(); event.stopPropagation();
          scheduler.current?.cancel();
          advance({ x: event.clientX, y: event.clientY }, 'commit');
          finish(false);
        }}
        onPointerCancel={() => finish(true)}
        onLostPointerCapture={() => finish(true)}
        onKeyDown={event => {
          if (event.key === 'Escape' && gesture.current) {
            event.preventDefault(); event.stopPropagation(); finish(true); return;
          }
          if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'z' && scene.onGeometryUndo) {
            event.preventDefault(); event.stopPropagation();
            if (gesture.current) finish(true); else scene.onGeometryUndo();
            return;
          }
          const arrows: Record<string, [number, number]> = { ArrowUp: [0, -4], ArrowDown: [0, 4], ArrowLeft: [-4, 0], ArrowRight: [4, 0] };
          const delta = arrows[event.key];
          if (!delta || gesture.current) return;
          event.preventDefault(); event.stopPropagation();
          if(layerKeys&&scene.plane&&scene.snap&&(event.key==='ArrowUp'||event.key==='ArrowDown')){
            const direction=event.key==='ArrowUp' ? 1 : -1;
            if((key==='plane'||key==='rotation')&&scene.onPlaneChange){
              const next=gridPlaneLayerStep(scene.plane,scene.snap.atoms,direction);
              if(next)scene.onPlaneChange(next,'commit');
              return;
            }
            if(scene.planeThickness&&scene.onThicknessChange){
              const next=gridThicknessLayerStep(scene.plane,scene.planeThickness,key==='thickness-start'?0:1,scene.snap.atoms,direction);
              if(next)scene.onThicknessChange(next,'commit');
              return;
            }
          }
          if (key === 'rotation' && scene.plane) {
            const sign = event.key === 'ArrowUp' || event.key === 'ArrowRight' ? 1 : -1;
            scene.onPlaneChange?.({...scene.plane,angle:(scene.plane.angle ?? 0)+sign},'commit');
            return;
          }
          try { updateFor(key,screen,false)?.(delta[0], delta[1], 'commit'); } catch { /* Projection is temporarily unavailable. */ }
        }}>{symbol}</button>;
    })}
  </div>;
}
