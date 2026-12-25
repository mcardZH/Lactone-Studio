'use strict';

const { validateNetDispersion } = require('./net-dispersion.cjs');
const { validateNetSolvation } = require('./pes-security.cjs');
const { validateNetMdMethod, validateAseNetCalculator } = require('./dynamics-security.cjs');
const {isDeepStrictEqual:same}=require('node:util');
const {assert,plain,boundedJSON,validateStructure}=require('./security.cjs');
const {validSourceStampFingerprints}=require('./native-source-stamp.cjs');
const {sessionIdentity,SOLVATION_SOLVENTS}=require('./xtb-security.cjs');
const {cpuResourceSnapshot}=require('./cpu-resources.cjs');
const {nativeAlpbSupported,validateNativeSolvationEvidence}=require('./conformer-solvation.cjs');
const {XTB_METHOD_IDS,supportsXtbOperation}=require('./xtb-capabilities.cjs');
const {METHODS:NET_ENTRIES}=require('./net-model-registry.cjs');
const ELEMENTS='H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn'.split(' ');
const NET_METHODS=[...NET_ENTRIES].filter(([,entry])=>entry.sampling&&!entry.retired).map(([id])=>id);
const METHODS=Object.freeze([...XTB_METHOD_IDS,...NET_METHODS]);
const OPERATIONS=Object.freeze(['md','metadynamics']);
const DEFAULTS=Object.freeze({threads:2,maxSteps:100000,maxEvaluations:200001,maxFrames:2000,seed:731,dtFs:2,frictionPerFs:.01,reportEvery:20,shakeHydrogenBonds:true});
const ANNEAL_DEFAULTS=Object.freeze({lowTemperatureK:0,highTemperatureK:600,cycleDurationFs:10000,cycles:5});
const META_DEFAULTS=Object.freeze({temperatureK:300,durationFs:50000,sampleEveryFs:100,depositEveryFs:100,heightEV:.01,sigmaAngstrom:.5,maxHistory:1000});
const SPHERE_DEFAULTS=Object.freeze({temperatureK:300,durationFs:50000,sampleEveryFs:100});
const MD_DEFAULTS=Object.freeze({temperatureK:600,durationFs:50000,sampleEveryFs:100});
const TERMINAL=new Set(['completed','stopped','error']);
const finite=(v,lo=-1e12,hi=1e12)=>typeof v==='number'&&Number.isFinite(v)&&v>=lo&&v<=hi;
const integer=(v,lo,hi)=>Number.isSafeInteger(v)&&v>=lo&&v<=hi;
function keys(value,allowed){assert(plain(value)&&Object.keys(value).every(k=>allowed.includes(k)),'Unknown or invalid sampling field');}
function validateInitialVelocityCorrection(value){
  if(value==null)return;
  keys(value,['algorithm','initialization','triggered','degreesOfFreedom','hydrogenCount','beforeKineticEnergyHartree','afterKineticEnergyHartree','beforeTemperatureK','afterTemperatureK','hydrogenScale','hydrogenKineticEnergyHartree','nonHydrogenKineticEnergyHartree','ceilingTemperatureK','sourceArtifact']);
  assert(value.algorithm==='xtb-h-only-initial-cap-v1'&&value.initialization==='automatic'&&typeof value.triggered==='boolean'&&integer(value.degreesOfFreedom,1,Number.MAX_SAFE_INTEGER)&&integer(value.hydrogenCount,0,Number.MAX_SAFE_INTEGER)&&value.ceilingTemperatureK===8000&&value.sourceArtifact==='stdout.txt','Invalid native initial-velocity source');
  for(const key of ['beforeKineticEnergyHartree','afterKineticEnergyHartree','beforeTemperatureK','afterTemperatureK','hydrogenKineticEnergyHartree','nonHydrogenKineticEnergyHartree'])assert(finite(value[key],0),'Invalid native initial-velocity value');
  assert(finite(value.hydrogenScale,0,1),'Invalid native hydrogen velocity scale');
  const near=(a,b)=>Math.abs(a-b)<=1e-10*Math.max(1,Math.abs(a),Math.abs(b));
  assert(near(value.beforeKineticEnergyHartree,value.hydrogenKineticEnergyHartree+value.nonHydrogenKineticEnergyHartree),'Initial kinetic-energy components disagree');
  assert(value.triggered===(value.beforeTemperatureK>8000),'Initial velocity correction trigger disagrees');
  if(value.triggered){
    assert(value.hydrogenCount>0&&value.hydrogenKineticEnergyHartree>0&&value.hydrogenScale<1&&near(value.afterTemperatureK,8000),'Invalid triggered initial velocity correction');
    assert(near(value.afterKineticEnergyHartree,value.nonHydrogenKineticEnergyHartree+value.hydrogenKineticEnergyHartree*value.hydrogenScale**2),'Hydrogen-only kinetic-energy correction disagrees');
  }else assert(value.hydrogenScale===1&&value.beforeKineticEnergyHartree===value.afterKineticEnergyHartree&&value.beforeTemperatureK===value.afterTemperatureK,'Untriggered initial velocities changed');
  if(value.beforeKineticEnergyHartree>0)assert(near(value.afterTemperatureK,value.beforeTemperatureK*value.afterKineticEnergyHartree/value.beforeKineticEnergyHartree),'Initial temperature and kinetic energy disagree');
}
function steps(value,dt,zero=false){assert(finite(value,zero?0:dt,Number.MAX_SAFE_INTEGER),'Invalid sampling duration');const n=Math.round(value/dt);assert(Math.abs(n*dt-value)<=1e-9,'Duration must be an integer multiple of the MD timestep');return n;}
function selected(values,ids,min=1){return Array.isArray(values)&&values.length>=min&&new Set(values).size===values.length&&values.every(id=>ids.has(id));}
function samplingSegmentFields(request,step){
  if(request.segment===undefined)return{};
  const fields={segment:structuredClone(request.segment),velocityInitialization:'fresh',biasInitialization:request.operation==='metadynamics'?'fresh':'not-applicable'};
  if(step!==undefined){assert(Number.isSafeInteger(step)&&step>=0&&Number.isSafeInteger(request.segment.completedStepsBefore+step),'Invalid complete sampling segment step');Object.assign(fields,{localStep:step,localTimeFs:step*request.dtFs,cumulativeStep:request.segment.completedStepsBefore+step,cumulativeTimeFs:(request.segment.completedStepsBefore+step)*request.dtFs});}
  return fields;
}
function validateSegmentProgress(value,request){
  const expected=samplingSegmentFields(request,value.step);
  for(const key of ['segment','velocityInitialization','biasInitialization','localStep','localTimeFs','cumulativeStep','cumulativeTimeFs'])assert(same(value[key],expected[key]),'Sampling segment/source progress differs from its fresh-run request');
}
function annealingSegments(a){const lo=a.lowTemperatureK,hi=a.highTemperatureK;return a.cycleDurationFs===undefined?[['heating',a.heatingFs,lo,hi],['high-hold',a.highHoldFs,hi,hi],['cooling',a.coolingFs,hi,lo],['low-hold',a.lowHoldFs,lo,lo]]:[['heating',a.cycleDurationFs*.1,lo,hi],['high-hold',a.cycleDurationFs*.7,hi,hi],['cooling',a.cycleDurationFs*.2,hi,lo]];}
function isPeriodic(request){return Boolean(request.structure?.cell?.pbc.some(Boolean));}
function samplingDriver(request){
  if(request.operation==='md'&&(request.integrator==='ase'||isPeriodic(request)||NET_METHODS.includes(request.method)))
    return {driver:'ase-bussi',reason:'ase-bussi-ordinary-md'};
  if(['md','metadynamics'].includes(request.operation)&&supportsXtbOperation(request.method,request.operation))
    return {driver:'native-xtb-md',reason:request.operation==='metadynamics'?'native-rmsd-metadynamics':'native-ordinary-md'};
  return {driver:'ase-langevin',reason:'ase-forcefield-or-temperature-bias-route'};
}
function requiresXtbRuntime(request){
  const {driver}=samplingDriver(request);
  return driver==='native-xtb-md'||driver==='ase-langevin'&&['gfnff','gfn0'].includes(request.method);
}
function samplingBackend(request){
  if (NET_METHODS.includes(request.method)) return 'net';
  return isPeriodic(request)&&['gfn1','gfn2'].includes(request.method)?'tblite':'libxtb';
}
function validateStart(raw,cpu=cpuResourceSnapshot()){
  boundedJSON(raw);keys(raw,['schema','stamp','runIdentity','segment','operation','structure','method','integrator','device','dispersion','charge','uhf','frozenAtomIds','constraints','calculator','solvation','annealing','metadynamics','molecularMD','sphericalMD','sphere','coreProtection','nativeProtection','memoryBudgetBytes','driver','driverReason','hydrogenMassAmu','maxWallTimeSeconds',...Object.keys(DEFAULTS)]);
  validateNetDispersion(raw.method,raw.dispersion);
  assert(raw.schema===1&&OPERATIONS.includes(raw.operation)&&METHODS.includes(raw.method),'Unsupported sampling operation/method');
  if(raw.segment!==undefined){keys(raw.segment,['id','previousSegmentId','completedStepsBefore']);assert(['md','metadynamics'].includes(raw.operation),'Fresh continuation segments belong only to MD/MTD');sessionIdentity(raw.segment.id);if(raw.segment.previousSegmentId!==undefined){sessionIdentity(raw.segment.previousSegmentId);assert(raw.segment.previousSegmentId!==raw.segment.id,'Sampling segment cannot be its own predecessor');}assert(integer(raw.segment.completedStepsBefore,0,Number.MAX_SAFE_INTEGER),'Invalid previously completed integration steps');}
  const stamp=raw.stamp;keys(stamp,['documentId','revision','activationEpoch','graphFingerprint','coordinatesFingerprint','constraintsFingerprint']);
  assert(typeof stamp.documentId==='string'&&stamp.documentId.length>0&&integer(stamp.revision,0,Number.MAX_SAFE_INTEGER)&&validSourceStampFingerprints(stamp)&&(stamp.activationEpoch===undefined||integer(stamp.activationEpoch,0,Number.MAX_SAFE_INTEGER)),'Invalid sampling source stamp');
  keys(raw.runIdentity,['taskId','runId']);sessionIdentity(raw.runIdentity.taskId);sessionIdentity(raw.runIdentity.runId);
  const ids=validateStructure(raw.structure),atoms=raw.structure.atoms;
  const periodic=isPeriodic(raw),net=NET_METHODS.includes(raw.method),route=samplingDriver(raw);
  const ordinaryNative=route.driver==='native-xtb-md',bussi=route.driver==='ase-bussi';
  assert(ids.size>0&&(raw.structure.dimension??3)===3&&raw.structure.periodicSource?.completeness!=='partial','Sampling requires complete 3D source geometry');
  assert(raw.integrator===undefined||raw.integrator===(bussi?'ase':'xtb'),'Sampling integrator differs from the available route');
  if(periodic){
    assert(bussi&&(net||raw.structure.cell.pbc.every(Boolean))&&raw.structure.cell.pbcProvenance?.kind!=='unconfirmed','Periodic MD uses ASE with a confirmed fixed cell and supported axes');
    assert(raw.sphere===undefined&&raw.solvation===undefined&&raw.nativeProtection===undefined&&raw.coreProtection===undefined,'Periodic MD only uses fixed-cell geometry and its exact freezes');
  }else assert(!raw.structure.bonds?.some(b=>b.image?.some(Boolean)),'Nonperiodic sampling cannot use image connections');
  if(net){
    assert(bussi,'NET sampling requires the ASE integrator');
    validateNetMdMethod(raw.method,periodic,raw.device,raw.charge,raw.uhf+1);
  }
  else assert(raw.device===undefined,'Only NET sampling accepts an accelerator device');
  assert(atoms.every(a=>ELEMENTS.includes(a.element)&&integer(a.formalCharge??0,-100,100)&&[a.x,a.y,a.z].every(v=>finite(v,-1e6,1e6))),'Invalid sampling atom');
  assert(integer(raw.charge,-100,100),'Explicit integer sampling charge required');const electrons=atoms.reduce((s,a)=>s+ELEMENTS.indexOf(a.element)+1,0)-raw.charge;
  const {charge:sourceCharge,multiplicity}=raw.structure;
  assert(sourceCharge===undefined||sourceCharge===raw.charge,'Source charge differs from sampling request');
  if(raw.method==='gfnff'){
    assert(raw.uhf===undefined||raw.uhf===0,'GFN-FF has no spin Hamiltonian');
    assert(electrons>0&&(multiplicity===undefined||integer(multiplicity,1,electrons+1)
      &&(electrons-(multiplicity-1))%2===0),'Sampling source multiplicity/electron parity mismatch');
  }else{
    assert(integer(raw.uhf,0,Number.MAX_SAFE_INTEGER-1),'Invalid sampling UHF');
    const trained=NET_ENTRIES.get(raw.method)?.electronicState==='trained'&&(!['pet-mad-1.6-xs','pet-mad-1.6-s'].includes(raw.method)||periodic);
    assert(trained||electrons>0&&raw.uhf<=electrons&&(electrons-raw.uhf)%2===0,
      'Sampling UHF/electron parity mismatch');
    assert(multiplicity===undefined||multiplicity===raw.uhf+1,'Source multiplicity differs from sampling request');
  }
  if(raw.operation==='spherical-md'){const neighbours=atoms.map(()=>new Set());for(const b of raw.structure.bonds??[]){neighbours[b.a].add(b.b);neighbours[b.b].add(b.a);}const pending=new Set(atoms.map((_,i)=>i));let fragments=0;while(pending.size){fragments++;const first=pending.values().next().value;pending.delete(first);const stack=[first];while(stack.length)for(const i of neighbours[stack.pop()])if(pending.delete(i))stack.push(i);}assert(fragments>=2,'Spherical multi-molecule sampling requires at least two connected components');}
  const value={...DEFAULTS,...structuredClone(raw),frozenAtomIds:raw.frozenAtomIds??[],constraints:raw.constraints??[]};
  const explicitMd=bussi||raw.integrator!==undefined;
  if((explicitMd||value.method==='gfnff')&&raw.shakeHydrogenBonds===undefined)value.shakeHydrogenBonds=false;
  if(explicitMd){
    if(bussi||!value.segment||value.nativeProtection?.core||value.coreProtection)assert(value.dtFs===2,'Ordinary MD, ASE-Bussi and protected native core use a 2 fs timestep');
    value.integrator=bussi?'ase':'xtb';
    const mass=value.shakeHydrogenBonds?1:4;
    assert(value.hydrogenMassAmu===undefined||value.hydrogenMassAmu===mass,'Hydrogen mass must match the X–H constraint choice');
    value.hydrogenMassAmu=mass;
  }else assert(value.hydrogenMassAmu===undefined||(value.hydrogenMassAmu===4&&value.method==='gfnff'),'Invalid legacy hydrogen mass');
  if(value.method==='gxtb'){assert(ordinaryNative&&raw.seed===undefined&&atoms.every(atom=>ELEMENTS.indexOf(atom.element)<103),'g-xTB requires the native MD/MTD route, supported elements and program-random initialization');delete value.seed;}
  if(value.method==='gfnff')assert(value.shakeHydrogenBonds===false,'GFN-FF uses unrestrained X–H with 4 amu for new MD');
  if(ordinaryNative)assert(value.coreProtection===undefined&&value.sphere===undefined&&value.frozenAtomIds.length===0,'Ordinary xTB MD stays native; core/sphere/XYZ protection requires an explicitly supported native definition');
  if(value.nativeProtection!==undefined){
    assert(ordinaryNative,'Native protection belongs only to ordinary native xTB MD');const p=value.nativeProtection;keys(p,['core','sphere']);assert(p.core!==undefined||p.sphere!==undefined,'Empty native protection is not a scientific definition');
    if(p.core!==undefined){const c=p.core;keys(c,['kind','atomIds','forceConstantEVPerAngstrom2']);assert(c.kind==='pairwise-distance'&&selected(c.atomIds,ids,2)&&finite(c.forceConstantEVPerAngstrom2,1e-6,6000),'Invalid native pairwise-distance core definition');}
    if(p.sphere!==undefined){const s=p.sphere;keys(s,['kind','centerAngstrom','radiusAngstrom','exponent']);assert(s.kind==='polynomial'&&s.exponent===30&&Array.isArray(s.centerAngstrom)&&s.centerAngstrom.length===3&&s.centerAngstrom.every(v=>finite(v,-1e6,1e6))&&finite(s.radiusAngstrom,.01,10000),'Invalid native polynomial sphere definition');}
  }
  assert(Array.isArray(value.frozenAtomIds)&&new Set(value.frozenAtomIds).size===value.frozenAtomIds.length&&value.frozenAtomIds.every(id=>ids.has(id))&&value.frozenAtomIds.length<atoms.length,'Invalid or fully frozen sampling atoms');
  assert(Array.isArray(value.constraints)&&(ordinaryNative||bussi||value.constraints.length===0),'The selected MD driver does not consume B/A/D definitions');
  const constraintIds=new Set();
  for(const row of value.constraints){
    keys(row,['id','objectId','type','atomIds','value','images']);
    const size={B:2,A:3,D:4}[row.type];
    assert(size&&typeof row.id==='string'&&row.id.length>0&&!constraintIds.has(row.id)&&(row.objectId===undefined||typeof row.objectId==='string')
      &&Array.isArray(row.atomIds)&&row.atomIds.length===size&&row.atomIds.every(id=>ids.has(id))
      &&finite(row.value,row.type==='D'?-180:0,row.type==='B'?1e6:180)
      &&(row.type==='D'||row.value>0)&&(row.type!=='A'||row.value<180),'Invalid B/A/D constraint');
    if(row.images!==undefined)assert(periodic&&bussi&&Array.isArray(row.images)&&row.images.length===size
      &&row.images.every(image=>Array.isArray(image)&&image.length===3&&image.every(Number.isSafeInteger))
      &&!row.images[0].some(Boolean),'Invalid fixed-cell B/A/D image references');
    const endpoints=row.atomIds.map((id,index)=>JSON.stringify([id,row.images?.[index]??[0,0,0]]));
    assert(new Set(endpoints).size===size,'Repeated B/A/D endpoint');
    constraintIds.add(row.id);
  }
  assert(typeof value.shakeHydrogenBonds==='boolean'&&(value.memoryBudgetBytes===undefined||integer(value.memoryBudgetBytes,1,Number.MAX_SAFE_INTEGER)),'Invalid SHAKE/host memory budget');
  if(ordinaryNative&&value.shakeHydrogenBonds){const fixed=new Set(value.frozenAtomIds),pairs=(value.structure.bonds??[]).filter(b=>atoms[b.a].element==='H'||atoms[b.b].element==='H');assert(pairs.every(b=>Math.hypot(atoms[b.a].x-atoms[b.b].x,atoms[b.a].y-atoms[b.b].y,atoms[b.a].z-atoms[b.b].z)>1e-8),'SHAKE requires nonzero source X-H bond lengths');assert(3*(atoms.length-fixed.size)>pairs.filter(b=>!fixed.has(atoms[b.a].id)||!fixed.has(atoms[b.b].id)).length,'SHAKE leaves no free physical degrees of freedom');}
  assert((value.method==='gxtb'||integer(value.seed,0,ordinaryNative?0x7fffffff:0xffffffff))&&integer(value.maxSteps,1,Number.MAX_SAFE_INTEGER)&&integer(value.maxEvaluations,1,Number.MAX_SAFE_INTEGER)&&(value.maxWallTimeSeconds===undefined||finite(value.maxWallTimeSeconds,.01,Number.MAX_VALUE))&&integer(value.maxFrames,1,Number.MAX_SAFE_INTEGER)&&integer(value.reportEvery,1,Number.MAX_SAFE_INTEGER)&&finite(value.dtFs,.01,2)&&finite(value.frictionPerFs,1e-6,1),'Invalid sampling integration/resource budget');
  const cores=cpu.logicalCpuCount;assert(integer(cores,1,Number.MAX_SAFE_INTEGER)&&integer(value.threads,1,cores),'Invalid sampling CPU budget');
  const calc={accuracy:2,maxIterations:250,electronicTemperatureK:300,...raw.calculator,...(explicitMd?{accuracy:2}:{})};keys(calc,['accuracy','maxIterations','electronicTemperatureK']);
  assert(finite(calc.accuracy,.001,10)&&integer(calc.maxIterations,1,2000)&&finite(calc.electronicTemperatureK,0,10000),'Invalid sampling calculator settings');value.calculator=calc;
  if(value.solvation!==undefined){
    const sol=value.solvation;
    if (net) validateNetSolvation(value.method, sol, value.structure);
    else {
      keys(sol,['model','solvent']);
      assert(ordinaryNative||bussi
        ? !periodic&&sol.model==='alpb'&&nativeAlpbSupported(value.method,value.operation,sol.solvent)
        : ['gfn1','gfn2'].includes(value.method)&&SOLVATION_SOLVENTS[sol.model]?.[value.method]?.includes(sol.solvent),
      'Unsupported sampling solvation model/solvent');
    }
  }
  if(value.coreProtection!==undefined){const c=value.coreProtection;keys(c,['atomIds','forceConstantEVPerAngstrom2']);assert(selected(c.atomIds,ids),'Invalid protected core identity');c.forceConstantEVPerAngstrom2??=10;assert(finite(c.forceConstantEVPerAngstrom2,1e-6,1000),'Invalid core protection strength');}
  const op=value.operation,dt=value.dtFs;
  for(const [operation,field] of [['md','molecularMD'],['anneal','annealing'],['metadynamics','metadynamics'],['spherical-md','sphericalMD']])assert(op===operation||raw[field]===undefined,'Configuration belongs to another sampling route');
  let requiredFrames;
  if(op==='anneal'){
    const legacy=['heatingFs','highHoldFs','coolingFs','lowHoldFs'],rawAnneal=value.annealing??{};keys(rawAnneal,[...Object.keys(ANNEAL_DEFAULTS),...legacy]);const hasLegacy=legacy.some(k=>rawAnneal[k]!==undefined);assert(!hasLegacy||rawAnneal.cycleDurationFs===undefined,'Do not combine canonical and legacy annealing schedules');
    const defaults=hasLegacy?{lowTemperatureK:0,highTemperatureK:600,cycles:5,heatingFs:100,highHoldFs:100,coolingFs:100,lowHoldFs:100}:ANNEAL_DEFAULTS,a={...defaults,...rawAnneal};assert(finite(a.lowTemperatureK,0,5000)&&finite(a.highTemperatureK,a.lowTemperatureK,5000)&&integer(a.cycles,1,1000),'Invalid annealing settings');
    assert(hasLegacy||finite(a.cycleDurationFs,dt,Number.MAX_SAFE_INTEGER),'Invalid annealing cycle duration');
    const total=annealingSegments(a).reduce((n,[name,duration])=>n+steps(duration,dt,hasLegacy&&name.includes('hold')),0)*a.cycles;assert(total<=value.maxSteps,'Annealing exceeds step budget');requiredFrames=Math.floor(total/value.reportEvery)+a.cycles;value.annealing=a;
  }else{
    const field=op==='metadynamics'?'metadynamics':op==='md'?'molecularMD':'sphericalMD',defaults=op==='metadynamics'?META_DEFAULTS:op==='md'?MD_DEFAULTS:SPHERE_DEFAULTS,a={...defaults,...value[field]};keys(a,[...Object.keys(defaults),...(op==='metadynamics'?['atomIds']:[])]);
    assert(finite(a.temperatureK,.01,5000),'Invalid sampling temperature');const n=steps(a.durationFs,dt),interval=steps(a.sampleEveryFs,dt);assert(n<=value.maxSteps,'Sampling duration exceeds step budget');
    if(value.segment)assert(Number.isSafeInteger(value.segment.completedStepsBefore+n),'Cumulative sampling segment steps exceed integer representation');
    function gcd(a,b){while(b)[a,b]=[b,a%b];return a;}const reports=value.reportEvery,overlap=Math.floor(n/(interval*reports/gcd(interval,reports)))+Number(n%reports===0&&n%interval!==0);requiredFrames=Math.ceil(n/interval)+Math.floor(n/reports)-overlap;
    if(op==='metadynamics'){a.atomIds??=atoms.map(a=>a.id);assert(selected(a.atomIds,ids,2)&&finite(a.heightEV,1e-8,10)&&finite(a.sigmaAngstrom,1e-4,10)&&integer(a.maxHistory,1,Number.MAX_SAFE_INTEGER)&&Math.floor((n-(ordinaryNative?1:0))/steps(a.depositEveryFs,dt))+1<=a.maxHistory,'Invalid RMSD bias or complete history budget');}value[field]=a;
  }
  assert(op!=='spherical-md'||value.sphere!==undefined,'Legacy spherical MD requires an explicit sphere');
  if(value.sphere!==undefined){const s=value.sphere;keys(s,['centerAngstrom','radiusAngstrom','forceConstantEVPerAngstrom2']);s.forceConstantEVPerAngstrom2??=1;assert(Array.isArray(s.centerAngstrom)&&s.centerAngstrom.length===3&&s.centerAngstrom.every(v=>finite(v,-1e6,1e6))&&finite(s.radiusAngstrom,.01,1e6)&&finite(s.forceConstantEVPerAngstrom2,1e-6,1000),'Invalid explicit sampling sphere');}
  assert(requiredFrames<=value.maxFrames,'Configured sampling exceeds retained frame budget');
  const selection=samplingDriver(value);assert((value.driver===undefined||value.driver===selection.driver)&&(value.driverReason===undefined||value.driverReason===selection.reason),'Sampling driver differs from the actual capability route');value.driver=selection.driver;value.driverReason=selection.reason;
  if(value.driver==='native-xtb-md')assert(value.maxEvaluations>=steps((value.operation==='metadynamics'?value.metadynamics:value.molecularMD).durationFs,dt)+2,'Native MD requires the locked N+2 upper-bound energy/gradient budget (actual count is not reported)');
  boundedJSON(value);return structuredClone(value);
}
function validateCoordinates(values,request){
  const atoms=request.structure.atoms,frozen=new Set(request.frozenAtomIds);
  assert(Array.isArray(values)&&values.length===atoms.length,'Incomplete sampling frame');
  for(let i=0;i<atoms.length;i++){
    const a=atoms[i],b=values[i];
    assert(b&&a.id===b.id&&a.element===b.element&&[b.x,b.y,b.z].every(v=>finite(v,-1e6,1e6))&&(a.formalCharge??0)===(b.formalCharge??0),'Sampling atom/charge identity changed');
    if(frozen.has(a.id))assert(['x','y','z'].every(k=>a[k]===b[k]),'Sampling moved an XYZ freeze');
  }
  return frozen;
}
// ase_md.hydrogen_rows fixes the source image once. Never re-wrap the
// returned frame or use the XYZ evaluation mask in place of the source mask.
function sourceBondShift(cell,a,b,image) {
  if (!cell?.pbc.some(Boolean)) return [0,0,0];
  const shift = n => [0,1,2].map(k => n.reduce((sum,x,i) => sum+x*cell.vectors[i][k],0));
  if (image) return shift(image);
  const [u,v,w]=cell.vectors;
  const cross=(x,y)=>[x[1]*y[2]-x[2]*y[1],x[2]*y[0]-x[0]*y[2],x[0]*y[1]-x[1]*y[0]];
  const dot=(x,y)=>x[0]*y[0]+x[1]*y[1]+x[2]*y[2];
  const volume=dot(u,cross(v,w)),dual=[cross(v,w),cross(w,u),cross(u,v)].map(row=>row.map(x=>x/volume));
  const delta=[b.x-a.x,b.y-a.y,b.z-a.z],f=dual.map(row=>dot(row,delta));
  const n=f.map((x,i)=>cell.pbc[i]?-Math.round(x):0);
  const offset=shift(n),radius=Math.hypot(...delta.map((x,i)=>x+offset[i]));
  // A competing image within this radius must lie in all reciprocal
  // intervals. If not unique (skew/tie), don't guess the worker's choice.
  return dual.every((row,i)=>!cell.pbc[i] || Math.abs(f[i]+n[i])+radius*Math.hypot(...row)<1-1e-10)
    ? offset : null;
}
function validateAseHydrogenLengths(value,request,shake) {
  const {atoms,bonds,cell}=request.structure, observed=shake.observedBondLengthsAngstrom;
  const length=(a,b,shift)=>Math.hypot(b.x-a.x+shift[0],b.y-a.y+shift[1],b.z-a.z+shift[2]);
  let count=0,max=0,complete=true;
  if (observed!==undefined) assert(Array.isArray(observed) && observed.length===shake.hydrogenBondCount
    && observed.every(x=>finite(x)&&x>0),'Invalid ASE X-H bond lengths');
  if (shake.enabled) for (const {a,b,image} of bonds??[]) {
    if (atoms[a].element!=='H'&&atoms[b].element!=='H') continue;
    const ordinal=count++,offset=sourceBondShift(cell,atoms[a],atoms[b],image);
    if (!offset) { complete=false; continue; }
    const target=length(atoms[a],atoms[b],offset),actual=length(value.coordinates[a],value.coordinates[b],offset);
    assert(target>0 && (observed===undefined || Math.abs(actual-observed[ordinal])<=1e-9),'ASE X-H bond differs from frame coordinates');
    max=Math.max(max,Math.abs(actual-target));
  }
  assert(count===shake.hydrogenBondCount && max<=1e-5 && max<=shake.maxBondResidualAngstrom+1e-9
    && (!complete || Math.abs(max-shake.maxBondResidualAngstrom)<=1e-9),'ASE X-H residual differs from source and frame coordinates');
}
function validateAseFrame(value,request,context){
  const evidence=value.aseMD,calculator=value.calculatorEvidence;
  const backend=!context&&request.device&&calculator?.engine==='net'?'net':samplingBackend(request);
  assert(value.driver==='ase-bussi'&&plain(evidence)&&evidence.driver==='ase-bussi'&&evidence.method===request.method
    &&evidence.backend===backend&&evidence.dtFs===2&&evidence.thermostat==='Bussi'&&evidence.thermostatTimeConstantFs===500
    &&evidence.hydrogenMassAmu===request.hydrogenMassAmu&&evidence.shakeHydrogenBonds===request.shakeHydrogenBonds,
    'ASE MD driver, parameters or provider evidence differ');
  assert(plain(calculator)&&same(calculator,evidence.calculatorEvidence)&&calculator.engine===backend&&calculator.method===request.method
    &&typeof calculator.version==='string'&&calculator.version.length>0&&integer(calculator.evaluations,1,request.maxEvaluations),
    'Missing task-owned ASE calculator evidence');
  if (backend === 'net' && (context || calculator.energyHartree !== undefined))
    validateAseNetCalculator(calculator, request, value.physicalEnergyEV, context);
  if(request.method==='gfnff')assert(typeof calculator.identity?.ffModelId==='string'&&calculator.identity.ffModelId.length>0,
    'Missing fixed GFN-FF model identity');
  assert(finite(evidence.fixedPositionResidualAngstrom,0,1e-6)&&finite(evidence.fixedVelocityResidualAngstromPerFs,0,1e-7),
    'ASE fixed atom residuals differ');
  const definitions=request.constraints,observed=evidence.internalConstraints??[];
  assert(Array.isArray(observed)&&observed.length===definitions.length,'Missing ASE B/A/D residuals');
  for(const [index,wanted] of definitions.entries()){
    const actual=observed[index],distance=wanted.type==='B';
    assert(plain(actual)&&actual.id===wanted.id&&actual.type===wanted.type&&same(actual.atomIds,wanted.atomIds)
      &&actual.target===wanted.value&&actual.unit===(distance?'angstrom':'degree')&&finite(actual.actual)
      &&finite(Math.abs(actual.residual),0,distance?1e-5:1e-3)&&finite(Math.abs(actual.velocityResidual),0,distance?1e-6:1e-4),
      'Invalid ASE B/A/D target or residual');
  }
  const shake=value.diagnostics.shake;
  assert(plain(shake)&&shake.algorithm==='ASE-RATTLE'&&shake.enabled===request.shakeHydrogenBonds
    &&integer(shake.hydrogenBondCount,0,Number.MAX_SAFE_INTEGER)
    &&finite(shake.maxBondResidualAngstrom,0,1e-5),'Missing or invalid ASE X–H constraint evidence');
  assert(evidence.shake===undefined || same(evidence.shake,shake),'ASE X-H diagnostic and calculator evidence differ');
  validateAseHydrogenLengths(value,request,shake);
}
function validateNativeProtectionEvidence(evidence,request){
  const wanted=request.nativeProtection,coordinates=request.constraints??[];if(!wanted&&!coordinates.length&&evidence===undefined)return;
  keys(evidence,['core','sphere','coordinateTransform','constraints','sharedForceConstantHartreePerBohr2']);const near=(a,b)=>finite(a)&&Math.abs(a-b)<=1e-9*Math.max(1,Math.abs(b)),bohr=.529177210903,hartree=27.211386024367243,atoms=request.structure.atoms;
  if(wanted?.core){const c=evidence.core,w=wanted.core,indices=w.atomIds.map(id=>atoms.findIndex(a=>a.id===id)+1),factor=bohr*bohr/hartree;
    assert(plain(c)&&c.kind==='pairwise-distance'&&same(c.atomIds,w.atomIds)&&same(c.nativeAtomIndices,indices)&&c.forceConstantEVPerAngstrom2===w.forceConstantEVPerAngstrom2
      &&finite(c.inputForceConstantHartreePerBohr2)&&Math.abs(c.inputForceConstantHartreePerBohr2-w.forceConstantEVPerAngstrom2*factor)<=1e-8
      &&near(c.actualPairForceConstantEVPerAngstrom2,c.inputForceConstantHartreePerBohr2/factor/(indices.length-1))&&Array.isArray(c.pairs)&&c.pairs.length===indices.length*(indices.length-1)/2,'Native core actual force constant, atom mapping or pair count differs');let index=0;for(let i=0;i<indices.length;i++)for(let j=0;j<i;j++){const p=c.pairs[index++],a=atoms[indices[i]-1],b=atoms[indices[j]-1];assert(p&&same(p.atomIds,[w.atomIds[i],w.atomIds[j]])&&same(p.nativeAtomIndices,[indices[i],indices[j]])&&near(p.referenceDistanceAngstrom,Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z)),'Native core reference pair does not match the source');}}
  else assert(evidence.core===null,'Unexpected native core protection');
  if(wanted?.sphere){const s=evidence.sphere,w=wanted.sphere;assert(plain(s)&&s.kind==='polynomial'&&same(s.centerAngstrom,w.centerAngstrom)&&s.radiusAngstrom===w.radiusAngstrom&&s.exponent===30&&Array.isArray(s.nativeCenterBohr)&&s.nativeCenterBohr.every(v=>v===0)&&s.nativeCenterBohr.length===3&&near(s.nativeRadiusBohr,w.radiusAngstrom/bohr)&&s.energyScaleHartree===1&&s.appliesTo==='all-atoms','Native polynomial sphere definition changed');}
  else assert(evidence.sphere===null,'Unexpected native sphere protection');
  const rows=evidence.constraints??[];
  assert(Array.isArray(rows)&&rows.length===coordinates.length,'Native B/A/D inventory differs');
  for(const [index,wanted] of coordinates.entries()){
    const row=rows[index],indices=wanted.atomIds.map(id=>atoms.findIndex(atom=>atom.id===id)+1);
    assert(plain(row)&&row.id===wanted.id&&row.type===wanted.type&&same(row.atomIds,wanted.atomIds)&&same(row.nativeAtomIndices,indices)
      &&row.value===wanted.value&&row.unit===(wanted.type==='B'?'angstrom':'degree'),'Native B/A/D reference target or atom order differs');
  }
  if(coordinates.length||evidence.sharedForceConstantHartreePerBohr2!==undefined){
    const expected=evidence.core?.inputForceConstantHartreePerBohr2??.5332861530968455;
    assert(finite(evidence.sharedForceConstantHartreePerBohr2)&&Math.abs(evidence.sharedForceConstantHartreePerBohr2-expected)<=1e-8,'Native shared B/A/D and atom-group force constant differs');
  }
  const offset=wanted?.sphere?wanted.sphere.centerAngstrom.map(v=>-v):[0,0,0],transform=evidence.coordinateTransform;assert(plain(transform)&&transform.kind===(wanted?.sphere?'translation':'identity')&&Array.isArray(transform.offsetAngstrom)&&transform.offsetAngstrom.length===3&&transform.offsetAngstrom.every((v,i)=>v===offset[i]),'Native source-coordinate transformation changed');
}
function validateFrame(value,request,context){
  validateSegmentProgress(value,request);
  const native=request.driver==='native-xtb-md';assert((value.driver??'ase-langevin')===(request.driver??'ase-langevin'),'Sampling frame driver changed');
  if(native&&request.operation==='metadynamics'){
    const m=request.metadynamics,e=value.nativeMD?.metadynamics,near=(a,b)=>finite(a)&&Math.abs(a-b)<=1e-9*Math.max(1,Math.abs(b));
    assert(plain(e)&&same(e.atomIds,m.atomIds)&&same(e.nativeAtomIndices,m.atomIds.map(id=>request.structure.atoms.findIndex(a=>a.id===id)+1))
      &&e.heightEV===m.heightEV&&e.sigmaAngstrom===m.sigmaAngstrom&&e.depositEveryFs===m.depositEveryFs&&e.maxHistory===m.maxHistory
      &&e.depositSteps===steps(m.depositEveryFs,request.dtFs)&&near(e.factorHartree,m.heightEV/27.211386024367243)
      &&near(e.alphaInverseBohr2,.529177210903**2/(2*m.sigmaAngstrom**2))&&e.scoordFs===(e.depositSteps-1)*request.dtFs
      &&e.rampPerStep===.03&&e.initialReference==='explicit-input-geometry'&&e.historyPolicy==='complete-no-rolling'
      &&e.depositTiming==='pre-step'&&e.instantaneousBiasEnergy==='not-reported'&&value.metaBiasEV===null&&value.physicalEnergyEV===null,
      'Native MTD parameter/identity/energy evidence differs');
  }
  const bussi=request.driver==='ase-bussi',frozen=validateCoordinates(value.coordinates,request);
  assert(['trajectory','sampled-candidate'].includes(value.role)&&integer(value.frameIndex,0,request.maxFrames-1)&&integer(value.step,0,request.maxSteps)&&finite(value.timeFs,0)&&Math.abs(value.timeFs-value.step*request.dtFs)<1e-9,'Invalid sampling frame role/time');
  assert(typeof value.stageId==='string'&&value.stageId.length<=100&&value.collectionId===(value.role==='sampled-candidate'?'sampled-candidates':'sampling-trajectory')&&integer(value.biasHistoryCount,0,request.metadynamics?.maxHistory??0),'Invalid sampling stage/collection/bias identity');
  assert(native&&value.velocitiesAngstromPerFs===null||Array.isArray(value.velocitiesAngstromPerFs)&&value.velocitiesAngstromPerFs.length===request.structure.atoms.length&&value.velocitiesAngstromPerFs.every(v=>Array.isArray(v)&&v.length===3&&v.every(x=>finite(x))),'Invalid sampled velocities');
  request.structure.atoms.forEach((a,i)=>{if(frozen.has(a.id))assert(value.velocitiesAngstromPerFs?.[i].every(v=>v===0),'Frozen atom acquired velocity');});
  for(const field of ['physicalEnergyEV','coreBiasEV','metaBiasEV','sphereBiasEV','sampledPotentialEV','kineticEnergyEV','temperatureK','targetTemperatureK'])assert(native&&['physicalEnergyEV','coreBiasEV','metaBiasEV','sphereBiasEV','sampledPotentialEV','kineticEnergyEV','temperatureK'].includes(field)&&value[field]===null||finite(value[field],field==='physicalEnergyEV'||field==='sampledPotentialEV'?-1e12:0),'Invalid sampled energy/temperature');
  if([value.physicalEnergyEV,value.coreBiasEV,value.metaBiasEV,value.sphereBiasEV,value.sampledPotentialEV].every(v=>v!==null)){const total=value.physicalEnergyEV+value.coreBiasEV+value.metaBiasEV+value.sphereBiasEV;assert(Math.abs(total-value.sampledPotentialEV)<=1e-9*Math.max(1,Math.abs(total)),'Biased and physical energy identities differ');}
  assert(value.optimizationPerformed===false&&value.requiresUnbiasedOptimization===(value.role==='sampled-candidate'),'Sampling cannot claim optimized candidates');
  assert(plain(value.diagnostics)&&finite(value.diagnostics.maxWallPenetrationAngstrom,0),'Missing sphere penetration diagnostic');
  if(bussi)validateAseFrame(value,request,context);
  if(request.coreProtection){const c=value.diagnostics.core;assert(plain(c)&&finite(c.rmsdAngstrom,0)&&finite(c.maxResidualAngstrom,0)&&integer(c.rank,0,3)&&c.orientationUnique===(c.rank>=2)&&['none','single-atom','collinear-or-coincident'].includes(c.degeneracy),'Invalid core relative-geometry diagnostic');}
  const internal=request.constraints??[];
  if(native&&(request.nativeProtection||internal.length)){assert(value.physicalEnergyEV===null&&value.coreBiasEV===(request.nativeProtection?.core?null:0)&&value.sphereBiasEV===(request.nativeProtection?.sphere?null:0),'Native total potential cannot be relabelled physical energy or split into invented bias components');}
  if(native&&internal.length){
    const rows=value.diagnostics.nativeConstraintResiduals;
    assert(Array.isArray(rows)&&rows.length===internal.length,'Missing native B/A/D frame residuals');
    for(const [index,wanted] of internal.entries()){
      const row=rows[index];
      assert(plain(row)&&row.id===wanted.id&&row.type===wanted.type&&row.value===wanted.value&&row.unit===(wanted.type==='B'?'angstrom':'degree')
        &&finite(row.actual)&&finite(row.residual,0),'Invalid native B/A/D frame residual');
      const difference=row.actual-row.value,wrapped=wanted.type==='D'?((difference+180)%360+360)%360-180:difference;
      assert(Math.abs(row.residual-Math.abs(wrapped))<=1e-8,'Native B/A/D frame residual differs from its target');
    }
  }
  if(!request.coreProtection&&!request.nativeProtection?.core)assert(value.coreBiasEV===0,'Unexpected core bias');if(request.operation!=='metadynamics')assert(value.metaBiasEV===0,'Unexpected metadynamics bias');if(!request.sphere&&!request.nativeProtection?.sphere)assert(value.sphereBiasEV===0&&value.diagnostics.maxWallPenetrationAngstrom===0,'Unexpected sphere bias');
  if(native){const c=value.nativeMD;assert(plain(c)&&c.method===request.method&&typeof c.version==='string'&&c.version.length>0&&/^[a-f0-9]{64}$/.test(c.inputSha256??'')&&c.shakeHydrogenBonds===request.shakeHydrogenBonds&&['xtb.trj','mdrestart'].includes(c.sourceArtifact)&&integer(c.rawIndex,0,Number.MAX_SAFE_INTEGER)&&['pre-step','restart-final'].includes(c.frameTiming)&&['half-step','restart','unavailable'].includes(c.velocityPhase)&&typeof c.nativeClosed==='boolean','Missing native MD phase/parameter/source evidence');assert(request.hydrogenMassAmu!==undefined?c.hydrogenMassAmu===request.hydrogenMassAmu&&c.hydrogenMassMode==='fixed-amu'&&c.hydrogenMassScaling===undefined:c.hydrogenMassScaling===1&&(c.hydrogenMassAmu===undefined||c.hydrogenMassAmu===null)&&(c.hydrogenMassMode===undefined||c.hydrogenMassMode==='natural'),'Native hydrogen mass evidence differs from request');assert((c.sourceArtifact==='mdrestart')===(c.frameTiming==='restart-final'),'Native MD source phase changed');if(c.sourceArtifact==='mdrestart')assert(value.step===steps((request.operation==='metadynamics'?request.metadynamics:request.molecularMD).durationFs,request.dtFs)&&c.nativeClosed===true&&value.physicalEnergyEV===null&&value.sampledPotentialEV===null&&value.kineticEnergyEV===null&&value.temperatureK===null,'Final native restart cannot borrow another frame energy/temperature');}
  if(value.diagnostics.shake)assert(value.diagnostics.shake.enabled===request.shakeHydrogenBonds,'Observed SHAKE toggle differs from the request');
  if(native){const e=value.nativeMD;validateNativeSolvationEvidence(e.nativeSolvation,request);validateInitialVelocityCorrection(e.initialVelocityCorrection);assert(request.nativeProtection||internal.length||request.operation==='metadynamics'?e.energyDefinition==='native-total-including-sampling-potentials':e.energyDefinition===undefined||e.energyDefinition==='native-physical-potential','Native potential-energy definition differs');validateNativeProtectionEvidence(e.nativeProtection,request);if(request.nativeProtection?.sphere){const s=request.nativeProtection.sphere,penetration=Math.max(0,...value.coordinates.map(a=>Math.hypot(a.x-s.centerAngstrom[0],a.y-s.centerAngstrom[1],a.z-s.centerAngstrom[2])-s.radiusAngstrom));assert(Math.abs(penetration-value.diagnostics.maxWallPenetrationAngstrom)<=1e-6,'Native sphere penetration differs from source-frame coordinates');}}
  if(!native&&!bussi&&request.shakeHydrogenBonds){const s=value.diagnostics.shake,pairs=(request.structure.bonds??[]).filter(b=>request.structure.atoms[b.a].element==='H'||request.structure.atoms[b.b].element==='H');assert(plain(s)&&s.enabled===true&&s.algorithm==='ASE-RATTLE'&&s.hydrogenBondCount===pairs.length&&finite(s.maxBondResidualAngstrom,0,1e-6),'Requested SHAKE lacks its actual constraint residual');const length=(atoms,b)=>Math.hypot(atoms[b.a].x-atoms[b.b].x,atoms[b.a].y-atoms[b.b].y,atoms[b.a].z-atoms[b.b].z),residual=Math.max(0,...pairs.map(b=>Math.abs(length(value.coordinates,b)-length(request.structure.atoms,b))));assert(residual<=1e-6&&Math.abs(residual-s.maxBondResidualAngstrom)<=1e-9,'Sampled X-H distances do not satisfy the selected SHAKE constraint');}
  if(!native&&!bussi&&request.method==='gfnff'){const c=value.calculatorEvidence;assert(plain(c)&&c.engine==='native-xtb'&&c.method==='gfnff'&&typeof c.version==='string'&&/^[a-f0-9]{64}$/.test(c.forceFieldTopologySha256??'')&&integer(c.evaluations,1,request.maxEvaluations)&&c.spinTreatment==='not-supported'&&same(c.coordinateTransform,{kind:'identity',offsetAngstrom:[0,0,0]})&&c.lastEvaluation?.nativeClosed===true,'Invalid fixed-topology native GFN-FF identity');}
  if(!native&&!bussi&&request.method==='gfn0'){const c=value.calculatorEvidence;assert(plain(c)&&c.engine==='native-xtb'&&c.method==='gfn0'&&typeof c.version==='string'&&c.forceFieldTopologySha256===undefined&&integer(c.evaluations,1,request.maxEvaluations)&&c.spinTreatment==='native-uhf'&&same(c.coordinateTransform,{kind:'identity',offsetAngstrom:[0,0,0]})&&c.lastEvaluation?.nativeClosed===true&&c.lastEvaluation.topologyReadFromOwnedSeed===false,'Invalid isolated native GFN0 identity');}
  assert(same(value.units,{coordinates:'angstrom',velocity:'angstrom/fs',energy:'eV',time:'fs',temperature:'K'}),'Sampling units changed');
}
function expectedBiasHistoryCount(request){
  if(request.operation!=='metadynamics')return 0;
  const m=request.metadynamics,total=steps(m.durationFs,request.dtFs),interval=steps(m.depositEveryFs,request.dtFs);
  // Native deposits before integration; the final restart is not another deposit.
  return 1+Math.floor((total-(request.driver==='native-xtb-md'?1:0))/interval);
}
function validateHistory(entry,request){const m=request.metadynamics;assert(m&&plain(entry)&&integer(entry.index,0,m.maxHistory-1)&&integer(entry.step,0,request.maxSteps)&&entry.step===entry.index*steps(m.depositEveryFs,request.dtFs)&&entry.timeFs===entry.step*request.dtFs&&same(entry.atomIds,m.atomIds)&&entry.heightEV===m.heightEV&&entry.sigmaAngstrom===m.sigmaAngstrom&&Array.isArray(entry.coordinatesAngstrom)&&entry.coordinatesAngstrom.length===m.atomIds.length&&entry.coordinatesAngstrom.every(v=>Array.isArray(v)&&v.length===3&&v.every(x=>finite(x,-1e6,1e6))),'Invalid complete RMSD bias history');}
function expectedFrames(request){
  const frames=[],dt=request.dtFs;let step=0;
  if(request.operation==='anneal'){const a=request.annealing,lo=a.lowTemperatureK;
    for(let cycle=0;cycle<a.cycles;cycle++){
      for(const[name,duration,start,end]of annealingSegments(a)){
        const n=steps(duration,dt,true);for(let i=1;i<=n;i++){step++;if(step%request.reportEvery===0)frames.push({step,role:'trajectory',targetTemperatureK:start+(end-start)*i/n,stageId:`cycle-${cycle+1}-${name}`,cycleIndex:cycle});}
      }frames.push({step,role:'sampled-candidate',targetTemperatureK:lo,stageId:`cycle-${cycle+1}-end`,cycleIndex:cycle});
    }
  }else{const a=request.operation==='metadynamics'?request.metadynamics:request.operation==='md'?request.molecularMD:request.sphericalMD,n=steps(a.durationFs,dt),interval=steps(a.sampleEveryFs,dt);for(step=1;step<=n;step++){const candidate=step%interval===0||step===n;if(candidate||step%request.reportEvery===0)frames.push({step,role:candidate?'sampled-candidate':'trajectory',targetTemperatureK:a.temperatureK,stageId:request.operation});}}
  return frames;
}
function validateEvent(value,session){
  assert(plain(value)&&value.schema===1&&value.sessionId===session.id&&same(value.stamp,session.request.stamp)&&same(value.runIdentity,session.request.runIdentity)&&value.operation===session.request.operation&&value.method===session.request.method&&value.seq===session.workerSeq+1,'Sampling worker identity/sequence changed');
  // A worker can reject admission before it has a validated segment or any
  // scientific output. Preserve that exact error without claiming a step.
  const admissionError=value.kind==='error'&&value.seq===0&&value.nativeClosed===true&&value.lastFrame==null&&
    ['segment','velocityInitialization','biasInitialization','localStep','localTimeFs','cumulativeStep','cumulativeTimeFs','step'].every(key=>value[key]===undefined);
  if(!admissionError)validateSegmentProgress(value,session.request);
  assert(['stage','frame','progress','bias','native-started','native-closed',...TERMINAL].includes(value.kind),'Unknown sampling event');
  if(value.kind==='progress')assert(value.phase===(session.request.driver==='ase-bussi'?'ase-bussi':'native-md')&&integer(value.step,0,session.request.maxSteps)&&integer(value.frameCount,0,session.request.maxFrames)&&(value.candidateCount===undefined||integer(value.candidateCount,0,value.frameCount)),'Invalid observed MD progress');
  if(value.kind.startsWith('native-'))assert(requiresXtbRuntime(session.request)&&integer(value.pid,1,Number.MAX_SAFE_INTEGER)&&(value.kind==='native-started'||Number.isSafeInteger(value.code)),'Invalid native sampling child event');
  if(value.kind==='frame')validateFrame(value,session.request,session.aseContext);
  const resolved=session.xtbRuntime,actual=value.nativeMD??value.lastFrame?.nativeMD;
  if(resolved&&actual&&(actual.engineIdentity!==undefined||session.request.method==='gxtb'||/^6\.8\./.test(resolved.version)))
    assert(actual.version===resolved.version&&same(actual.engineIdentity,resolved.engineIdentity),'Native sampling frame runtime identity differs from the selected runtime');
  if(actual&&session.request.method==='gxtb')assert(actual.seedTreatment==='native-program-random'&&actual.requestedSeed===undefined&&actual.effectiveSeed===null,'g-xTB frame seed evidence differs');
  if(actual&&/^6\.8\./.test(resolved?.version??''))assert(actual.seedTreatment==='native-controlled'&&actual.requestedSeed===session.request.seed&&actual.effectiveSeed===session.request.seed,'Native frame seed readback differs');
  if(value.nativeSolvation!==undefined){assert(session.request.driver==='native-xtb-md','Native solvation requires native MD');validateNativeSolvationEvidence(value.nativeSolvation,session.request);}
  if(value.initialVelocityCorrection!=null){assert(session.request.driver==='native-xtb-md','Initial velocity correction requires native MD');validateInitialVelocityCorrection(value.initialVelocityCorrection);}
  if(value.nativeMD?.initialVelocityCorrection!=null)validateInitialVelocityCorrection(value.nativeMD.initialVelocityCorrection);
  if(value.lastFrame?.nativeMD?.initialVelocityCorrection!=null)validateInitialVelocityCorrection(value.lastFrame.nativeMD.initialVelocityCorrection);
  if(value.kind==='stage'&&value.stageId==='sampling'&&value.status==='started'){
    if(value.configuration){
      const {configuration:c}=value,{request:r}=session;
      assert(c.hydrogenMassAmu===r.hydrogenMassAmu&&c.shakeHydrogenBonds===r.shakeHydrogenBonds&&c.dtFs===r.dtFs,'Sampling configuration mass, constraint or timestep changed');
      assert(c.method===r.method&&c.charge===r.charge&&c.uhf===r.uhf&&c.structure?.charge===r.structure.charge
        &&c.structure?.multiplicity===r.structure.multiplicity,'Sampling configuration electronic state changed');
      assert(c.device===r.device&&same(c.dispersion,r.dispersion)&&same(c.solvation,r.solvation),'Sampling configuration NET recipe changed');
    }
    if(value.integration){
      const {hydrogenMassAmu,hydrogenMassMode,shakeHydrogenBonds,dtFs,driver}=value.integration;
      const mass=session.request.hydrogenMassAmu;
      assert(session.request.driver==='ase-bussi'
        ? driver==='ASE-Bussi'&&hydrogenMassAmu===mass&&shakeHydrogenBonds===session.request.shakeHydrogenBonds&&dtFs===session.request.dtFs
        : mass!==undefined?hydrogenMassAmu===mass&&hydrogenMassMode==='fixed-amu'
          : hydrogenMassAmu==null&&(hydrogenMassMode===undefined||hydrogenMassMode==='natural'),
      'Sampling integration mass evidence differs from request');
    }
  }
  if(value.kind==='completed'&&session.request.driver==='native-xtb-md'){
    if(session.request.method==='gxtb')assert(value.seed===undefined&&value.seedTreatment==='native-program-random'&&value.effectiveSeed===null,'g-xTB cannot claim a controlled numerical seed');
    else if(value.seedTreatment==='native-controlled'||/^6\.8\./.test(session.xtbRuntime?.version??''))assert(value.seedTreatment==='native-controlled'&&value.seed===session.request.seed&&value.effectiveSeed===session.request.seed,'Native effective seed differs from the resolved run seed');
  }
  if(value.kind==='bias')validateHistory(value.historyEntry,session.request);
  if(value.kind==='completed'){const native=session.request.driver==='native-xtb-md';assert(value.samplingCompleted===true&&value.optimizationPerformed===false&&value.requiresUnbiasedOptimization===true&&integer(value.candidateCount,1,session.request.maxFrames)&&integer(value.frameCount,value.candidateCount,session.request.maxFrames)&&integer(value.step,1,session.request.maxSteps)&&(native?value.driver==='native-xtb-md'&&value.evaluations===null&&value.evaluationCountSource==='not-reported-native-md'&&value.budgetEvaluationUpperBound===steps((session.request.operation==='metadynamics'?session.request.metadynamics:session.request.molecularMD).durationFs,session.request.dtFs)+2:integer(value.evaluations,1,session.request.maxEvaluations))&&same(value.postSamplingPotentials,{core:false,metadynamics:false,sphere:false})&&Array.isArray(value.biasHistory),'Invalid sampling completion identity');if(session.request.operation==='metadynamics'){value.biasHistory.forEach((h,i)=>{validateHistory(h,session.request);assert(h.index===i,'Incomplete RMSD bias history');});}else assert(value.biasHistory.length===0,'Unexpected bias history');}
  if(value.lastFrame!=null)validateFrame(value.lastFrame,session.request,session.aseContext);
  if(value.nativeTemperatureObservations!==undefined){
    const observations=value.nativeTemperatureObservations,seen=new Set(),request=session.request;
    const sourceCommit=session.xtbRuntime?.engineIdentity?.sourceCommit??'5071a8869720fb0ecd788af977159869b64a277c';
    assert(TERMINAL.has(value.kind)&&request.driver==='native-xtb-md'&&Array.isArray(observations)&&observations.length<=Math.ceil(request.maxSteps/200),'Invalid native temperature observation source');
    for(const row of observations){
      keys(row,['step','timeFs','printedAtStep','temperatureK','kineticEnergyEV','sourceArtifact','sourceCommit','velocityPhase','temperatureResolutionK','kineticEnergyResolutionHartree']);
      assert(integer(row.step,0,request.maxSteps-1)&&row.printedAtStep===row.step+1&&row.printedAtStep%200===0&&!seen.has(row.step)&&finite(row.timeFs)&&Math.abs(row.timeFs-row.step*request.dtFs)<=1e-8&&finite(row.temperatureK,0,10000)&&finite(row.kineticEnergyEV,0)&&row.sourceArtifact==='stdout.txt'&&row.sourceCommit===sourceCommit&&row.velocityPhase==='centred-before-SHAKE-and-rmrottr'&&row.temperatureResolutionK===1&&row.kineticEnergyResolutionHartree===0.0001,'Invalid native temperature observation timing or values');
      seen.add(row.step);
    }
  }
  if(value.thermostatWarning!==undefined){
    const w=value.thermostatWarning,target=(session.request.operation==='metadynamics'?session.request.metadynamics:session.request.molecularMD)?.temperatureK;
    keys(w,['kind','message','targetTemperatureK','averageTemperatureK','relativeDeviation']);
    assert(value.kind==='completed'&&session.request.driver==='native-xtb-md'&&value.nativeClosed===true&&value.step>=500&&w.kind==='average-temperature-deviation'&&w.message==='thermostating problem'&&w.targetTemperatureK===target&&finite(w.averageTemperatureK,Number.MIN_VALUE,10000)&&finite(w.relativeDeviation)&&Math.abs(w.relativeDeviation)>.02&&Math.abs(w.relativeDeviation-(w.averageTemperatureK-target)/target)<=1e-12,'Invalid native mean-temperature warning');
  }
  if(value.optionalDiagnostics!==undefined)assert(TERMINAL.has(value.kind)&&session.request.driver==='native-xtb-md'&&Array.isArray(value.optionalDiagnostics)&&value.optionalDiagnostics.every(message=>typeof message==='string'&&message.length>0&&message.length<=8192),'Invalid optional native MD diagnostics');
  if(value.kind==='error')assert(plain(value.error)&&typeof value.error.code==='string'&&typeof value.error.message==='string'&&value.error.message.length<=8192&&(value.error.details===undefined||plain(value.error.details)),'Invalid sampling error');
  if(TERMINAL.has(value.kind))assert(value.workerSettled===true,'Sampling worker did not settle');return value;
}
module.exports={METHODS,OPERATIONS,DEFAULTS,ANNEAL_DEFAULTS,META_DEFAULTS,SPHERE_DEFAULTS,MD_DEFAULTS,TERMINAL,sessionIdentity,validateStart,validateEvent,validateFrame,expectedFrames,expectedBiasHistoryCount,annealingSegments,samplingDriver,samplingBackend,requiresXtbRuntime,samplingSegmentFields,validateInitialVelocityCorrection};
