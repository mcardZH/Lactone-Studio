import {useCallback,useEffect,useLayoutEffect,useRef,useState,useSyncExternalStore} from 'react';
import {createProjectAssetIO,invokeProject,projectFormatFloor,projectSaveFormatVersion,type ProjectSessionDescription,type ProjectFormatVersion,type SyProjectInvoke} from './desktop-bridge';
import type {ProjectAssetWriter,ProjectAssetReader} from './result-snapshot';
import {commitWorkspaceProjectCapture} from './workspace-snapshot';
import WorkspaceChoiceDialog from '../web/WorkspaceChoiceDialog';
import {InputSettingsField,InputSettingsRow} from '../web/InputSettingsFields';
import {InputSettingsAction} from '../web/InputSettingsLayout';
import type {DisplaySettings} from '../modeling/contracts';

export interface ProjectWorkspacePorts<CaptureAnchor=undefined> {
  startManualCapture?():CaptureAnchor;
  capture(writer:ProjectAssetWriter,reader:ProjectAssetReader,options:{reuse:boolean;anchor?:CaptureAnchor}):Promise<unknown>;
  restore(state:unknown,reader:ProjectAssetReader):Promise<void>;
  revision:string; onError(message:string):void;
  externalRevision?:{subscribe(listener:()=>void):()=>void; read():number};
  restoring?:boolean;
  onSaved?(project:ProjectSessionDescription,detail:{automatic:boolean;asNew:boolean}):void;
}
export function createProjectReaderRouter(invoke:SyProjectInvoke,sessionId:string){
 let selected=sessionId,epoch=0;
 let retainedBatchBytes=0;const batchByteLimit=64*1024**2;
 const active=new Set<Promise<unknown>>(),verifiedBatchBytes=new Map<string,Uint8Array>();
 const clearBatchCache=()=>{epoch++;verifiedBatchBytes.clear();retainedBatchBytes=0;};
 const retain=(id:string,bytes:Uint8Array)=>{if(bytes.length>batchByteLimit)return;const old=verifiedBatchBytes.get(id);if(old){retainedBatchBytes-=old.length;verifiedBatchBytes.delete(id);}verifiedBatchBytes.set(id,bytes.slice());retainedBatchBytes+=bytes.length;while(retainedBatchBytes>batchByteLimit){const[first,value]=verifiedBatchBytes.entries().next().value!;verifiedBatchBytes.delete(first);retainedBatchBytes-=value.length;}};
 const track=<T,>(pending:Promise<T>)=>{active.add(pending);void pending.then(()=>active.delete(pending),()=>active.delete(pending));return pending;};
 return{reader:{
  read:(assetId:string)=>{const cached=verifiedBatchBytes.get(assetId);if(cached){verifiedBatchBytes.delete(assetId);verifiedBatchBytes.set(assetId,cached);return Promise.resolve(cached.slice());}return track(createProjectAssetIO(selected,'reader',invoke).reader.read(assetId));},
  readRange:(assetId:string,offset:number,length:number,expectedBytes:number)=>track(createProjectAssetIO(selected,'reader',invoke).reader.readRange!(assetId,offset,length,expectedBytes)),
  // One-pass consumers already keep the verified, decoded science. Hand them
  // the fresh batch buffer without making a second retained bytes cache.
  readManyTransient:(assetIds:readonly string[])=>track(createProjectAssetIO(selected,'reader',invoke).reader.readMany!(assetIds)),
  readMany:(assetIds:readonly string[])=>{const ownEpoch=epoch,ownSession=selected,retained=new Map(assetIds.flatMap(id=>{const bytes=verifiedBatchBytes.get(id);return bytes?[[id,bytes] as const]:[];}));return track((async()=>{
   const missing=[...new Set(assetIds.filter(id=>!retained.has(id)))],fresh=missing.length?await createProjectAssetIO(ownSession,'reader',invoke).reader.readMany!(missing):[];
   const accepted=new Map(missing.map((id,index)=>[id,fresh[index]]));
   // These exact immutable content hashes have just passed batch byte/hash
   // verification. Share only within this reader lease, never across rebind.
   if(epoch===ownEpoch)for(const[id,bytes]of accepted)retain(id,bytes);
   return assetIds.map(id=>(accepted.get(id)??retained.get(id)!).slice());
  })());},
 },clearBatchCache,rebind(next:string){selected=next;clearBatchCache();return Promise.allSettled([...active]).then(()=>undefined);}};
}
/** Display preference validation and project hydration may emit different key orders. */
export function projectDisplayRevision(display: DisplaySettings): string {
 return JSON.stringify(display, (_key,value:unknown) => {
  if(value===null||typeof value!=='object'||Array.isArray(value))return value;
  const fields=value as Record<string,unknown>;
  return Object.fromEntries(Object.keys(fields).sort().map(key=>[key,fields[key]]));
 });
}
export const projectCloseSaveIsCurrent=(savedRevision:string|null,currentRevision:string)=>savedRevision!==null&&savedRevision===currentRevision;
export const projectCopyName=(indexPath?:string)=>indexPath?indexPath.split(/[\\/]/).at(-1)!.replace(/\.es$/i,'')+'-copy':'project';
const noRevisionSubscription=()=>()=>{};
export type ProjectCloseDecision =
 | {kind:'clean'|'saved'|'discard';revision:string}
 | {kind:'cancel'};
interface ProjectCloseOptions {
 force?:boolean;
 notice?:string;
 hasOwnedWork?:boolean;
 signal?:AbortSignal;
}

/** A window owns one project. No timer writes an unnamed workspace. */
export function useProjectWorkspace<CaptureAnchor=undefined>(p:ProjectWorkspacePorts<CaptureAnchor>){
 const current=useRef(p);current.current=p;
 const revisionNow=useCallback(()=>{
  const {revision,externalRevision}=current.current;
  return externalRevision?`${externalRevision.read()}:${revision}`:revision;
 },[]);
 const invoke=window.sciyueDesktop?.syProject as SyProjectInvoke|undefined;
 const [project,setProject]=useState<ProjectSessionDescription|null>(null),[busy,setBusy]=useState(false),[status,setStatus]=useState('');
 const live=useRef(project);live.current=project;
 const [initialRevision]=useState(revisionNow);
 const saving=useRef(false),savedRevision=useRef<string|null>(initialRevision),automaticRevision=useRef<string|null>(null),alive=useRef(true),baselinePending=useRef(false),claimed=useRef(false),claiming=useRef(false);
 const formatFloor=useRef<ProjectFormatVersion>(1),writeBlocked=useRef(false);
 const [,setBaselineEpoch]=useState(0),routers=useRef(new Map<string,ReturnType<typeof createProjectReaderRouter>>()),closePending=useRef<{pending:Promise<ProjectCloseDecision>;signal?:AbortSignal}|null>(null);
 const [closeChoice,setCloseChoice]=useState<{force:boolean;notice?:string;clean:boolean;stopOwnedWork:boolean;stopping?:boolean;resolve(value:'save'|'discard'|'cancel'):void}|null>(null);
 const [nameChoice,setNameChoice]=useState<{name:string;location?:{locationToken:string;label:string};choosing:boolean;resolve(value:{name:string;locationToken:string}|null):void}|null>(null);
 // UI observes the dirty transition. Save and restore still compare each exact revision.
 const readDirty=useCallback(()=>savedRevision.current!==revisionNow(),[revisionNow]);
 const dirty=useSyncExternalStore(p.externalRevision?.subscribe??noRevisionSubscription,readDirty,readDirty);
 useLayoutEffect(()=>{if(baselinePending.current&&!p.restoring){
  baselinePending.current=false;savedRevision.current=revisionNow();automaticRevision.current=savedRevision.current;setBaselineEpoch(value=>value+1);
 }},[project,p.revision,p.restoring,revisionNow]);
 const readerFor=useCallback((value:ProjectSessionDescription)=>{let router=routers.current.get(value.sessionId);if(!router){router=createProjectReaderRouter(invoke!,value.sessionId);routers.current.set(value.sessionId,router);}return router.reader;},[invoke]);
 const save=useCallback(async(asNew=false,automatic=false,providedTarget?:{name:string;locationToken:string},throwOnError=false,signal?:AbortSignal)=>{
  if(signal?.aborted)return false;
  if(!invoke||saving.current||claiming.current||current.current.restoring||baselinePending.current){if(throwOnError)throw Object.assign(new Error('项目正在保存或载入，请在当前操作完成后再保存。'),{code:'SY_SAVE_BUSY'});return false;}
  if(writeBlocked.current||live.current?.writeProtection){if(!automatic){current.current.onError('项目恢复点由较新版本保存，当前项目只读；未覆盖保存或回收资产。');setStatus('项目只读');}if(throwOnError)throw Object.assign(new Error('项目由较新版本保存，当前项目只读。'),{code:'SY_SCHEMA_UNSUPPORTED'});return false;}
  if(live.current?.readOnly&&!asNew){
   const message='原项目有写入保护。可用“另存为”保存副本。';
   if(!automatic){current.current.onError(message);setStatus('项目只读');}
   if(throwOnError)throw Object.assign(new Error(message),{code:'SY_READ_ONLY'});
   return false;
  }
  if(automatic&&(!live.current?.manifest||automaticRevision.current===revisionNow()))return true;
  saving.current=true;setBusy(true);setStatus(automatic?'自动保存项目…':'保存项目…');
  const previous=live.current;let selected=previous,transactionId:string|undefined;
  try{
   const anchor=automatic?undefined:current.current.startManualCapture?.();
   const anchoredRevision=anchor===undefined?undefined:revisionNow();
   const sourceFormatFloor=projectFormatFloor(formatFloor.current,previous?.manifest?.formatVersion,previous?.recovery.auto?.formatVersion,previous?.recovery.previous?.formatVersion);
   if(asNew||!selected){
    const name=projectCopyName(previous?.indexPath);
    const target=providedTarget??await new Promise<{name:string;locationToken:string}|null>(resolve=>{
     const cancel=()=>complete(null);
     function complete(value:{name:string;locationToken:string}|null){
      signal?.removeEventListener('abort',cancel);resolve(value);
     }
     if(signal?.aborted){complete(null);return;}
     signal?.addEventListener('abort',cancel,{once:true});
     setNameChoice({name,choosing:false,resolve:complete});
    });setNameChoice(null);
    if(!target||signal?.aborted){setStatus('');return false;}const value=await invokeProject(invoke,{action:'create',...target});if('cancelled'in value){setStatus('');return false;}selected=value;
   }
   if(signal?.aborted){setStatus('');return false;}
   const revision=anchoredRevision??revisionNow();
   const started=await invokeProject(invoke,{action:'begin',sessionId:selected.sessionId,kind:automatic?'auto':'manual',state:null});transactionId=started.transactionId;
   const io=createProjectAssetIO(selected.sessionId,transactionId,invoke,[],Object.keys(selected.manifest?.assets??{}));
   // The initial save also publishes archived readers for live analysis
   // sources. Route them through the same movable lease as restored sources.
   const state=await current.current.capture(io.writer,readerFor(previous??selected),{reuse:previous?.sessionId===selected.sessionId,anchor});
   const references=new Set(io.assetIds());
   // Existing immutable assets may be reused by an unchanged lazy DTO.
   let preserveUnlisted=false;
   const visit=(value:unknown):void=>{if(typeof value==='string'&&(selected!.manifest?.assets[value]||references.has(value)))references.add(value);else if(Array.isArray(value))value.forEach(visit);else if(value&&typeof value==='object'){if((value as {preserveUnlistedAssets?:boolean}).preserveUnlistedAssets)preserveUnlisted=true;Object.values(value).forEach(visit);}};visit(state);
   if(preserveUnlisted&&previous?.sessionId===selected.sessionId)for(const id of previous.manifest?.assetIds??[])references.add(id);
   const requiredFormatVersion=projectSaveFormatVersion(state,sourceFormatFloor);
   if(signal?.aborted){setStatus('');return false;}
   const result=await invokeProject(invoke,{action:'commit',sessionId:selected.sessionId,transactionId,state,assetIds:[...references],requiredFormatVersion});transactionId=undefined;
   if(!alive.current)return false;
   const draining=!automatic&&previous&&previous.sessionId!==result.sessionId
    ?Promise.all([...routers.current.values()].map(router=>router.rebind(result.sessionId))):undefined;
   commitWorkspaceProjectCapture(state);formatFloor.current=requiredFormatVersion;
   if(!automatic){savedRevision.current=revision;live.current=result;setProject(result);if(draining&&previous){await draining;try{await invokeProject(invoke,{action:'close',sessionId:previous.sessionId});}catch(error){current.current.onError('新项目已保存，但旧项目尚未释放：'+(error instanceof Error?error.message:String(error)));}}}
   automaticRevision.current=revision;try{current.current.onSaved?.(result,{automatic,asNew});}catch(error){current.current.onError(error instanceof Error?error.message:String(error));}
   setStatus(automatic?'项目恢复副本已更新':'项目已保存');
   try{await invokeProject(invoke,{action:'gc',sessionId:result.sessionId});}catch(error){current.current.onError('项目已保存，冗余数据回收未完成：'+(error instanceof Error?error.message:String(error)));}return true;
  }catch(error){if(previous&&selected?.sessionId===previous.sessionId&&(error as {code?:string})?.code==='SY_SCHEMA_UNSUPPORTED')writeBlocked.current=true;current.current.onError(error instanceof Error?error.message:String(error));setStatus('保存未完成');if(throwOnError)throw error;return false;}
  finally{if(transactionId&&selected)await invokeProject(invoke,{action:'abort',sessionId:selected.sessionId,transactionId}).catch(()=>{});if(selected&&selected!==previous&&live.current?.sessionId!==selected.sessionId)await invokeProject(invoke,{action:'close',sessionId:selected.sessionId}).catch(()=>{});saving.current=false;if(alive.current)setBusy(false);}
 },[invoke,readerFor,revisionNow]);
 const reopen=useCallback(async(options:{unsaved?:'error'|'save'|'discard';signal?:AbortSignal}={})=>{
  const selected=live.current;
  options.signal?.throwIfAborted();
  if(!invoke||!selected?.manifest)throw Object.assign(new Error('当前项目还没有已保存的 .es 入口。'),{code:'SY_INDEX_MISSING'});
  if(saving.current||claiming.current||current.current.restoring||baselinePending.current)throw Object.assign(new Error('项目正在保存或载入，请在当前操作完成后重开。'),{code:'SY_PROJECT_BUSY'});
  if(savedRevision.current!==revisionNow()){
   if(options.unsaved==='save'){
    if(!await save(false,false,undefined,true)||savedRevision.current!==revisionNow())throw Object.assign(new Error('保存期间项目仍有修改，请检查后重开。'),{code:'SY_PROJECT_CHANGED'});
   }else if(options.unsaved!=='discard')throw Object.assign(new Error('项目有未保存修改，请指定 unsaved="save" 保存后重开，或 unsaved="discard" 载入手动保存点。'),{code:'SY_PROJECT_DIRTY'});
  }
  const revision=revisionNow();
  claiming.current=true;setBusy(true);
  try{
   const value=await invokeProject(invoke,{action:'read-saved',sessionId:selected.sessionId});
   options.signal?.throwIfAborted();
   if(live.current?.sessionId!==selected.sessionId||revisionNow()!==revision)throw Object.assign(new Error('读取保存点期间项目已有修改，已保留当前窗口。'),{code:'SY_PROJECT_CHANGED'});
   const floor=projectFormatFloor(value.manifest?.formatVersion,value.recovery.auto?.formatVersion,value.recovery.previous?.formatVersion);
   for(const router of routers.current.values())router.clearBatchCache();
   await current.current.restore(value.state,readerFor(value));
   formatFloor.current=floor;writeBlocked.current=!!value.writeProtection;live.current=value;
   baselinePending.current=true;setProject(value);setStatus(value.readOnly?'项目已只读重开':'项目已重新打开');
   return value;
  }finally{claiming.current=false;if(alive.current)setBusy(false);}
 },[invoke,readerFor,save,revisionNow]);
 const claim=useCallback(async()=>{
  if(!invoke||claimed.current)return;
  claimed.current=true;claiming.current=true;
  try{
   const claimedProject=await invokeProject(invoke,{action:'claim'});if(!('sessionId'in claimedProject))return;
   const {openRequestId,...value}=claimedProject;
   if(!alive.current){await invokeProject(invoke,{action:'close',sessionId:value.sessionId});return;}
   setBusy(true);
   try{
    const restoredFormatFloor=projectFormatFloor(value.manifest?.formatVersion,value.recovery.auto?.formatVersion,value.recovery.previous?.formatVersion);
    await current.current.restore(value.state,readerFor(value));
    formatFloor.current=restoredFormatFloor;writeBlocked.current=!!value.writeProtection;live.current=value;
    baselinePending.current=!value.recovered;savedRevision.current=value.recovered?null:savedRevision.current;
    setProject(value);setStatus(value.writeProtection?'项目只读：恢复点需要较新版本':value.readOnly?'项目只读：可另存为副本':value.recovered?'已恢复项目副本，请保存':'项目已打开');
   }catch(error){
    const message=(error instanceof Error?error.message:String(error)).slice(0,2000);
    if(openRequestId)await invokeProject(invoke,{action:'settle-open',sessionId:value.sessionId,openRequestId,status:'failed',message}).catch(()=>{});
    routers.current.get(value.sessionId)?.clearBatchCache();routers.current.delete(value.sessionId);
    await invokeProject(invoke,{action:'close',sessionId:value.sessionId}).catch(()=>{});throw error;
   }
   if(openRequestId)await invokeProject(invoke,{action:'settle-open',sessionId:value.sessionId,openRequestId,status:'loaded'});
  }finally{claiming.current=false;if(alive.current)setBusy(false);}
 },[invoke,readerFor]);
 useEffect(()=>{alive.current=true;void claim().catch(error=>current.current.onError(error instanceof Error?error.message:String(error)));return()=>{alive.current=false;for(const router of routers.current.values())router.clearBatchCache();};},[claim]);
 useEffect(()=>{if(!project?.manifest||!invoke)return;const timer=window.setInterval(()=>{void save(false,true);},5*60*1000);return()=>window.clearInterval(timer);},[project?.sessionId,Boolean(project?.manifest),invoke,save]);
 useEffect(()=>{if(!project)return;const title=document.title;document.title=`${project.indexPath.split(/[\\/]/).at(-1)} — Ester Studio`;return()=>{document.title=title;};},[project?.indexPath]);
 useEffect(()=>{const listener=(event:Event)=>{const action=(event as CustomEvent<string>).detail;if(action==='open'){void invokeProject(invoke!,{action:'open-new'}).catch(error=>current.current.onError(String(error)));}else if(action==='associate'){void invokeProject(invoke!,{action:'associate'}).then(()=>setStatus('已注册 .es 项目打开入口，可在 Windows 选择默认程序')).catch(error=>current.current.onError(String(error)));}else void save(action==='save-as');};
  if(invoke)window.addEventListener('sciyue-project-action',listener);
  const stopNative=invoke?window.sciyueDesktop?.onProjectAction?.(action=>listener(new CustomEvent('sciyue-project-action',{detail:action}))):undefined;
  const key=(event:KeyboardEvent)=>{if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='s'&&!event.altKey){event.preventDefault();event.stopImmediatePropagation();void save(event.shiftKey);}};
  if(invoke)window.addEventListener('keydown',key,true);return()=>{stopNative?.();window.removeEventListener('sciyue-project-action',listener);window.removeEventListener('keydown',key,true);};},[invoke,save]);
 // Preparation issues a revision-bound choice. Only a completed save
 // changes the persisted baseline. Discard leaves the working state intact.
 const requestClose=useCallback(({force=false,notice,hasOwnedWork=false,signal}:ProjectCloseOptions,stopOwnedWork?:()=>Promise<void>)=>{
  const active=closePending.current;
  if(active){
   if(active.signal===signal)return active.pending;
   // A different window-close request must never borrow this request's approval.
   return Promise.resolve<ProjectCloseDecision>({kind:'cancel'});
  }
  const pending=(async():Promise<ProjectCloseDecision>=>{
   if(signal?.aborted)return {kind:'cancel'};
   if(saving.current)throw new Error('项目正在保存，请完成后关闭。');
   const revision=revisionNow(),clean=projectCloseSaveIsCurrent(savedRevision.current,revision);
   if(!force&&clean&&!notice&&!hasOwnedWork)return {kind:'clean',revision};
   const choice=await new Promise<'save'|'discard'|'cancel'>(resolve=>{
    const cancel=()=>complete('cancel');
    function complete(value:'save'|'discard'|'cancel'){
     signal?.removeEventListener('abort',cancel);resolve(value);
    }
    if(signal?.aborted){complete('cancel');return;}
    signal?.addEventListener('abort',cancel,{once:true});
    setCloseChoice({force,notice,clean,stopOwnedWork:hasOwnedWork,resolve:complete});
   });
   try{
    if(choice==='cancel'||signal?.aborted)return {kind:'cancel'};
    if(choice==='discard'&&revisionNow()!==revision){
     current.current.onError('确认期间项目又有修改，已保留窗口；请检查后重新关闭。');
     return {kind:'cancel'};
    }
    if(stopOwnedWork){
     setCloseChoice(previous=>previous?{...previous,stopping:true}:null);
     await stopOwnedWork();
    }
   }finally{setCloseChoice(null);}
   if(signal?.aborted)return {kind:'cancel'};
   // Stopping can publish the final frame. Seal the state after that publication.
   if(choice==='discard')return {kind:'discard',revision:revisionNow()};
   if(!await save(!!live.current?.readOnly,false,undefined,false,signal)||signal?.aborted)return {kind:'cancel'};
   const saved=revisionNow();
   if(!projectCloseSaveIsCurrent(savedRevision.current,saved)){
    current.current.onError('保存期间项目又有修改，已保留窗口；请检查后重新关闭。');
    return {kind:'cancel'};
   }
   return {kind:'saved',revision:saved};
  })();
  const request={pending,signal};closePending.current=request;
  void pending.finally(()=>{if(closePending.current===request)closePending.current=null;}).catch(()=>{});
  return pending;
 },[save,revisionNow]);
 const prepareCloseDecision=useCallback((options?:ProjectCloseOptions,stopOwnedWork?:()=>Promise<void>)=>
  requestClose(options??{},stopOwnedWork),[requestClose]);
 const prepareClose=useCallback(
  async(force=false,notice?:string,stopOwnedWork?:()=>Promise<void>)=>
   (await requestClose({force,notice,hasOwnedWork:!!stopOwnedWork},stopOwnedWork)).kind!=='cancel',
  [requestClose],
 );
 const chooseLocation=async()=>{if(!invoke||!nameChoice||nameChoice.choosing)return;setNameChoice(value=>value?{...value,choosing:true}:value);try{const value=await invokeProject(invoke,{action:'choose-location'});if(!('cancelled'in value))setNameChoice(previous=>previous?{...previous,location:value}:previous);}catch(error){current.current.onError(error instanceof Error?error.message:String(error));}finally{setNameChoice(value=>value?{...value,choosing:false}:value);}};
 const validName=Boolean(nameChoice&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(nameChoice.name)&&!/\.$/.test(nameChoice.name)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(nameChoice.name));
 return{project,currentProject:()=>live.current,busy,status,dirty,save,reopen,prepareClose,prepareCloseDecision,closeRevision:revisionNow,reader:project?readerFor(project):null,
  dialog:nameChoice?<WorkspaceChoiceDialog title="保存项目" onCancel={()=>nameChoice.resolve(null)} actions={<>
    <InputSettingsAction onClick={()=>nameChoice.resolve(null)}>取消</InputSettingsAction>
    <InputSettingsAction variant="primary" disabled={!validName||!nameChoice.location||nameChoice.choosing}
      onClick={()=>nameChoice.resolve({name:nameChoice.name,locationToken:nameChoice.location!.locationToken})}>保存项目</InputSettingsAction>
  </>}>
      <p>完整项目文件：{nameChoice.name||'project'}.es</p>
      <InputSettingsRow>
        <InputSettingsField label="项目名称" controlWidth="text">
          <input autoFocus value={nameChoice.name} onChange={event=>setNameChoice(previous=>previous?{...previous,name:event.target.value}:previous)}/>
        </InputSettingsField>
      </InputSettingsRow>
      <InputSettingsRow>
        <InputSettingsField label="保存位置" controlWidth="text">
          <input readOnly value={nameChoice.location?.label??''} placeholder="请选择父目录"/>
        </InputSettingsField>
        <InputSettingsAction disabled={nameChoice.choosing} onClick={()=>void chooseLocation()}>选择…</InputSettingsAction>
      </InputSettingsRow>
  </WorkspaceChoiceDialog>:closeChoice?<WorkspaceChoiceDialog ariaLabel="项目关闭确认"
    title={closeChoice.force?'关闭项目':closeChoice.clean?'关闭窗口':'项目有未保存的修改'}
    onCancel={()=>{if(!closeChoice.stopping)closeChoice.resolve('cancel');}} actions={<>
      <InputSettingsAction disabled={closeChoice.stopping} onClick={()=>closeChoice.resolve('cancel')}>取消</InputSettingsAction>
      <InputSettingsAction disabled={closeChoice.stopping} onClick={()=>closeChoice.resolve('discard')}>{closeChoice.stopOwnedWork?'停止并关闭':'不保存并关闭'}</InputSettingsAction>
      {(!closeChoice.stopOwnedWork||!closeChoice.clean)&&<InputSettingsAction variant="primary" disabled={closeChoice.stopping} onClick={()=>closeChoice.resolve('save')}>{closeChoice.stopOwnedWork?'停止、保存并关闭':'保存并关闭'}</InputSettingsAction>}
    </>}>
    {closeChoice.stopping?<p role="status">正在停止本项目任务，等待结束回执。</p>:closeChoice.force?<p>关闭将停止本项目正在运行的任务。</p>:null}
    {closeChoice.notice?<p>{closeChoice.notice}</p>:null}
  </WorkspaceChoiceDialog>:null};
}
