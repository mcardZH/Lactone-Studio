import type { GridFunctionRequest, GridNativeCubeRequest } from './generation-contracts';
import type { ScalarFieldFunction } from '../surface-contracts';

export interface Main5GridFunction {
  number: number;
  label: string;
  unit?: string;
  kind?: ScalarFieldFunction;
  structure?: boolean;
}

export const gridGenerationFunctions: readonly Main5GridFunction[] = [
  { number: 1, label: '电子密度', unit: 'e/bohr^3', kind: 'electron-density' },
  { number: 2, label: '电子密度梯度模', unit: 'e/bohr^4' },
  { number: 3, label: '电子密度 Laplacian', unit: 'e/bohr^5' },
  { number: 4, label: '轨道波函数 ψ', unit: 'bohr^-3/2' },
  { number: 44, label: '轨道概率密度 |ψ|²', unit: 'bohr^-3' },
  { number: 5, label: '自旋密度', unit: 'e/bohr^3' },
  { number: 6, label: 'Hamiltonian 动能密度 K(r)', unit: 'hartree/bohr^3' },
  { number: 7, label: 'Lagrangian 动能密度 G(r)', unit: 'hartree/bohr^3' },
  { number: 8, label: '核电荷静电势', unit: 'a.u.', structure: true },
  { number: 9, label: '电子定域函数 ELF', unit: '1' },
  { number: 10, label: '定域轨道指标 LOL', unit: '1' },
  { number: 11, label: '局域信息熵' },
  { number: 12, label: '总静电势 ESP', unit: 'a.u.', kind: 'esp' },
  { number: 13, label: '约化密度梯度 RDG', unit: '1', kind: 'rdg' },
  { number: 14, label: '预分子 RDG', unit: '1', kind: 'rdg', structure: true },
  { number: 15, label: 'sign(λ₂)ρ', unit: 'e/bohr^3', kind: 'sign-lambda2-rho' },
  { number: 16, label: '预分子 sign(λ₂)ρ', unit: 'e/bohr^3', kind: 'sign-lambda2-rho', structure: true },
  { number: 17, label: 'α 电子相关空穴', unit: 'e/bohr^3' },
  { number: 18, label: '平均局部电离能 ALIE', unit: 'hartree', kind: 'alie' },
  { number: 19, label: '源函数' },
  { number: 20, label: '电子离域范围 EDR' },
  { number: 21, label: '轨道重叠距离函数 D(r)', unit: 'bohr' },
  { number: 22, label: '预分子 δg', unit: 'e/bohr^4', kind: 'delta-g', structure: true },
  { number: 23, label: 'Hirshfeld 分区 δg', unit: 'e/bohr^4', kind: 'delta-g' },
  { number: 24, label: '相互作用区指标 IRI', kind: 'iri' },
  { number: 25, label: '范德华势', unit: 'a.u.', structure: true },
  { number: 100, label: 'Multiwfn 自定义实空间函数' },
];

export const gridGenerationGroups = {
  density:'密度与导数', orbitals:'轨道与自旋', localization:'定域、离域与动能',
  electrostatics:'静电势与分子表面', interaction:'弱相互作用', excitation:'响应与激发态',
  reactivity:'反应性', advanced:'原生高级路线', custom:'用户自定义',
} as const;

/** Main 100→1 has its own orbital-number prompt for function 4. Main-5-only
 * reference arguments and the probability-density selector use their own card. */
export const gridNativeDualFunctions = gridGenerationFunctions.filter(item => ![17,19,20,21,44].includes(item.number));

export interface GridCatalogueItem {
  id: string;
  label: string;
  group: keyof typeof gridGenerationGroups;
  menu: string;
  source: 'wavefunction' | 'structure-or-wavefunction' | 'wavefunction-and-output' | 'attached-files' | 'cube';
  grid: 'shared' | 'native' | 'existing';
  execution: 'direct' | 'dedicated-workflow' | 'native-prompts' | 'user-recipe';
  evidence: 'native-cube' | 'native-menu' | 'reference-source' | 'user-defined';
  parameters: readonly string[];
  outputs: readonly string[];
  requirement?: string;
  /** Known native entrance only; later answers depend on selected materials and prompts. */
  defaultNativePrefix?: readonly string[];
}

const binding: Partial<Record<number, keyof typeof gridGenerationGroups>> = {
  4:'orbitals', 44:'orbitals', 5:'orbitals', 6:'localization', 7:'localization', 8:'electrostatics', 9:'localization', 10:'localization',
  11:'localization', 12:'electrostatics', 13:'interaction', 14:'interaction', 15:'interaction', 16:'interaction', 17:'localization',
  18:'electrostatics', 19:'density', 20:'localization', 21:'localization', 22:'interaction', 23:'interaction', 24:'interaction',
  25:'interaction', 100:'custom',
};
const controls: Partial<Record<number, readonly string[]>> = {
  4:['orbital'], 44:['orbital'], 17:['referenceBohr'], 19:['referenceBohr','sourceMode'], 20:['lengthBohr'],
  21:['edrExpansion'], 25:['probeAtomicNumber'], 100:['userFunction'],
};
const main5FileNames: Record<number,string> = {"1":"density.cub","2":"gradient.cub","3":"laplacian.cub","4":"MOvalue.cub","5":"spindensity.cub","6":"K(r).cub","7":"G(r).cub","8":"nucleiesp.cub","9":"ELF.cub","10":"LOL.cub","11":"infoentro.cub","12":"totesp.cub","13":"RDG.cub","14":"RDGprodens.cub","15":"signlambda2rho.cub","16":"signlambda2rhoprodens.cub","17":"fermihole.cub","18":"avglocion.cub","19":"srcfunc.cub","20":"EDR.cub","21":"EDRDmax.cub","22":"Delta_g.cub","23":"griddata.cub","24":"IRI.cub","25":"vdWpot.cub","44":"orbdens.cub","100":"userfunc.cub"};
const direct5 = gridGenerationFunctions.map((item): GridCatalogueItem => ({
  id: String(item.number), label:item.label, group:binding[item.number] ?? 'density', menu:'5 → ' + item.number + ' → 2',
  source:item.structure ? 'structure-or-wavefunction' : 'wavefunction', grid:'shared', execution:'direct', evidence:'native-cube',
  parameters:controls[item.number] ?? [], outputs:[main5FileNames[item.number]],
}));

export const gridInteractionLabel = {1:'NCI',2:'预分子 NCI',4:'IRI 分析',5:'DORI 分析',10:'IGM',[-10]:'mIGM',11:'IGMH'} as const;
const interactionIds = {1:'nci',2:'promol',4:'iri',5:'dori',10:'igm',[-10]:'migm',11:'igmh'} as const;
const interactionItems = (Object.keys(interactionIds).map(Number) as (keyof typeof interactionIds)[]).map((number): GridCatalogueItem => ({
  id:interactionIds[number], label:gridInteractionLabel[number], group:'interaction', menu:'20 → ' + number + ' → 3',
  source:[2,10,-10].includes(number) ? 'structure-or-wavefunction' : 'wavefunction',
  grid:'shared', execution:'direct', evidence:'native-cube', parameters:[10,-10,11].includes(number) ? ['fragments'] : [],
  outputs:[10,-10,11].includes(number) ? ['sl2r.cub','dg_inter.cub','dg_intra.cub','dg.cub'] : ['func1.cub','func2.cub'],
}));

const directSpecial: readonly GridCatalogueItem[] = [
  {id:'orbitals', label:'批量轨道波函数', group:'orbitals', menu:'200 → 3', source:'wavefunction', grid:'shared',
    execution:'direct', evidence:'native-cube', parameters:['orbitals','output'], outputs:['orbNNNNNN.cub','orbital.cub']},
  {id:'dual-function', label:'同网格双实空间函数', group:'advanced', menu:'100 → 1 → 3', source:'structure-or-wavefunction', grid:'shared',
    execution:'direct', evidence:'native-cube', parameters:['firstFunction','secondFunction','firstOrbital','secondOrbital'], outputs:['func1.cub','func2.cub'],
    requirement:'仅结构时，两种函数均须支持直接结构。双函数使用共同原生网格。'},
  {id:'surface-grid', label:'定量分子表面格点', group:'electrostatics', menu:'12 → −2 / 13', source:'wavefunction', grid:'native',
    execution:'direct', evidence:'native-cube', parameters:['isovalue','spacingBohr','mapping'], outputs:['surf.cub','mapfunc.cub'],
    requirement:'原生计算表面密度等值及格距。取色功能选择「无」时仅输出密度。'},
  {id:'vdw-components', label:'范德华势及排斥、色散分量', group:'interaction', menu:'20 → 6 → 4 / 5 / 6', source:'structure-or-wavefunction', grid:'shared',
    execution:'direct', evidence:'native-cube', parameters:['probeAtomicNumber'], outputs:['repul.cub','disp.cub','vdW.cub']},
  {id:'ow-fukui', label:'轨道加权 Fukui 与双描述符', group:'reactivity', menu:'22 → 4 / 7 → 5–8', source:'wavefunction', grid:'shared',
    execution:'direct', evidence:'native-cube', parameters:['deltaHartree'], outputs:['OW_f+.cub','OW_f-.cub','OW_f0.cub','OW_DD.cub']},
  {id:'free-volume', label:'自由体积原始及光滑格点', group:'advanced', menu:'300 → 1 → 1 → 2 / 4', source:'structure-or-wavefunction', grid:'native',
    execution:'direct', evidence:'native-cube', parameters:['originAngstrom','lengthsAngstrom','spacingAngstrom','radiusScale','smooth','closeBoundary'],
    outputs:['free_prim.cub','free_smooth.cub'], requirement:'原生模块由距离和盒长度确定实际网格。关闭平滑时仅导出原始自由区域。'},
  {id:'custom', label:'自定义 Multiwfn 原生路径', group:'custom', menu:'按当前版本的原生提示', source:'structure-or-wavefunction', grid:'native',
    execution:'user-recipe', evidence:'user-defined', parameters:['beforeGrid','afterGrid','outputNames','valueUnit','knownDomain'],
    outputs:[], requirement:'可选择已有材料并指定其原生文件名。菜单答案中使用已声明的附件/产物名或 @source；具体顺序以当前版本提示为准。'},
];

type NativeEvidenceItem = readonly [id:string,label:string,menu:string,group:GridCatalogueItem['group'],source:GridCatalogueItem['source'],outputs:readonly string[],requirement:string];
const primaryOther: readonly NativeEvidenceItem[] = [
  ['promolecule-property','原子波函数叠加的预分子场','5 → −1','interaction','attached-files',['原生主 5 场'],'为体系中的每种元素选择已有的单原子 WFN，附件用途选「原子参考」。'],
  ['deformation-property','原子参考的形变场','5 → −2','density','attached-files',['原生主 5 场'],'为体系中的每种元素选择同级别已有单原子 WFN，附件用途选「原子参考」。'],
  ['combine-wavefunctions','多波函数自定义实空间函数运算','5 → 0','advanced','attached-files',['原生主 5 场'],'需多个波函数、运算表达式、原生启动与结束提示。'],
  ['becke-weight','Becke 原子权重及重叠权重','5 → 111','electrostatics','structure-or-wavefunction',['Becke.cub'],
    '给一个原子序号与 0 可求原子权重，给两个不同原子序号可求重叠权重。'],
  ['hirshfeld-weight','Hirshfeld 原子及片段权重','5 → 112','electrostatics','structure-or-wavefunction',['Hirshfeld.cub'],
    '选择原子或片段序号，使用内置原子密度或匹配的原子波函数。'],
  ['native-grid-data','Multiwfn 已有格点导出','13 → 0','advanced','cube',['指定输出名 .cub'],'可从已有 CUBE 或已存原生格点导出。常规运算及导出可直接使用 ES 格点卡。'],
  ['native-cube-conversion','原生格式模块导出已载入格点','100 → 2 → 35','advanced','cube',['指定输出名 .cub'],'需已载入的体数据，等价的直接路径为原生主 13 或 ES 保存 CUB。'],
  ['adndp-orbitals','AdNDP 轨道及候选轨道','14 → 9 / 10','orbitals','attached-files',['AdNDP 轨道 .cub'],'需能提供原生 NAO/NPA 的输入，再按保存的 AdNDP 轨道或候选轨道编号导出。'],
  ['basins-cubes','盆区索引、选中盆及盆内场值','17 → −45 / −5 / 0','advanced','wavefunction',['basinana.cub','basinfunc.cub','basinsyn.cub','basinsel.cub','选中盆 .cub'],'先确定分区函数、格点和盆标识。离散索引场建议检查值含义及插值。'],
  ['excitation-fields','跃迁、电子–空穴与差分密度','18 → 1 → 10–17','excitation','wavefunction-and-output',
    ['hole.cub','electron.cub','空穴–电子重叠','跃迁密度','差分密度','跃迁电/磁偶极矩密度','Cele / Chole'],
    '需匹配的激发态输出、态号和实际分量。现有 ES 激发态入口支持总空穴/电子、NTO 及其绑定导出；其他分量逐原生路径接续。'],
  ['charge-transfer-density','按差分密度的电荷转移场','18 → 3','excitation','attached-files',['Cpos.cub','Cneg.cub'],'需匹配的密度差来源，以及实际选定的转移模式。'],
  ['nto-fields','自然跃迁轨道等值格点','18 → 6，再按轨道求值','excitation','wavefunction-and-output',['NTO 轨道 .cub'],'需态号、NTO 对和电子/空穴侧。复用已有 ES 激发态 NTO 轨道与导出。'],
  ['excited-natural-orbitals','激发态自然轨道格点','18 → 13，再按轨道求值','excitation','wavefunction-and-output',['激发态自然轨道 .cub'],'先确认态号并导出分量对应的自然轨道波函数。'],
  ['density-polarization','密度极化、跃迁密度与外部势','18 → 17','excitation','wavefunction-and-output',['denspolar.cub','transdens.cub','extpot.cub'],'需匹配的激发态数据及外场/频率或响应输入。'],
  ['averaged-nci','aNCI、平均密度与热波动','20 → 3 → 6 / 7 / 9','interaction','attached-files',['avgRDG.cub','avgsl2r.cub','avgdens.cub','thermflu.cub'],'需波函数列表或轨迹及原生平均设置。'],
  ['hirshfeld-becke','Hirshfeld / Becke 表面和映射','20 → 9 转主 12；12 → 1 → 5 / 6','electrostatics','structure-or-wavefunction',
    ['surf.cub','mapfunc.cub'],'指定片段、表面分区及 d_norm 等映射。现有 ES Hirshfeld 界面保留完整配对场。'],
  ['averaged-igm','aIGM / amIGM 平均场与热波动','20 → 12 / −12','interaction','attached-files',
    ['avgdg_inter.cub','avgsl2r.cub','avgRDG.cub','热波动与方差 .cub'],'需轨迹或结构序列、片段索引和平均设置。'],
  ['dispersion-density','原子贡献色散密度及差分','21 → 4','interaction','structure-or-wavefunction',['dispdens.cub','dispdensdiff.cub'],'原生色散方法、片段及差分条件决定输出。'],
  ['finite-difference-fukui','有限差分 Fukui、双描述符及相关场','22 → 3 → 5–8','reactivity','attached-files',
    ['f+.cub','f-.cub','f0.cub','DD.cub'],'需几何配对的 N、N+1、N−1 态或所选原生 FMO 路径。现有后处理反应性入口可选已完成的计算来源。'],
  ['fukui-potentials','Fukui 势及双描述符势','22 → 9 → 5–8','reactivity','attached-files',['f+P.cub','f-P.cub','f0P.cub','DDP.cub'],'需 N、N+1、N−1 态或所选原生 FMO 路径。'],
  ['ets-nocv','ETS–NOCV 轨道及变形密度','23 → 6–10','interaction','attached-files',['NOCV 轨道、配对密度、Pauli／轨道／总变形密度 .cub'],
    '需复合物与相容片段并确定 NOCV 配对或分量。'],
  ['polarizability-density','线性／非线性极化率密度','24 → 3','excitation','attached-files',['指定极化率密度分量 .cub'],'需有限场波函数/相容的响应字段、场强和分量。'],
  ['icss','等化学屏蔽面 ICSS/AICSS','25 → 3 → 2','advanced','wavefunction-and-output',
    ['ICSS.cub','AICSS.cub','ICSSXX.cub','ICSSYY.cub','ICSSZZ.cub'],'需对应屏蔽张量输出与原生网格定义。历史菜单 200 → 4 需按版本辨认。'],
  ['orbital-density-fitting','格点场轨道投影及拟合','200 → 13','orbitals','attached-files',['fitted.cub','轨道贡献 .cub'],'需已有格点、波函数和轨道筛选/拟合参数。'],
  ['domain-mask','等值域掩码','200 → 14 → 10','advanced','wavefunction',['domain.cub'],'先按原生函数和判据生成域，如 >0.001。随后选择要导出的域编号。'],
  ['stm','模拟 STM 的恒流格点','300 → 4','advanced','wavefunction',['STM.cub'],'需 STM 工作模式、偏压、费米能、XY/Z 范围和分辨率。'],
  ['ita-research','特殊菜单的 ITA 格点','2000 → 信息量 → 2 导出','advanced','attached-files',['ITA.cub'],'先选择 Shannon/Fisher 等量，再按各量的实际原生提示提供参考和网格。'],
  ['information-gain','自定义参考波函数的信息增益','−16','advanced','attached-files',['infogain.cub'],'需额外参考波函数，已核源代码出口。版本须确认入口可见。'],
];
const workflows = new Set(['native-grid-data','excitation-fields','nto-fields','hirshfeld-becke','finite-difference-fukui']);
const defaultPrefix: Record<string,readonly string[]> = {
  'promolecule-property':['5','-1'], 'deformation-property':['5','-2'], 'combine-wavefunctions':['5','0'],
  'becke-weight':['5','111'], 'hirshfeld-weight':['5','112'],
  'native-grid-data':['13','0'], 'native-cube-conversion':['100','2','35'], 'adndp-orbitals':['14'], 'basins-cubes':['17','1'],
  'excitation-fields':['18','1'], 'charge-transfer-density':['18','3'], 'nto-fields':['18','6'], 'excited-natural-orbitals':['18','13'],
  'density-polarization':['18','17'], 'averaged-nci':['20','3'], 'hirshfeld-becke':['12','1'],
  'averaged-igm':['20','12'], 'dispersion-density':['21','4'], 'finite-difference-fukui':['22','3'], 'fukui-potentials':['22','9'],
  'ets-nocv':['23'], 'polarizability-density':['24','3'], 'icss':['25','3'], 'orbital-density-fitting':['200','13'],
  'domain-mask':['200','14'], 'stm':['300','4'], 'ita-research':['2000'], 'information-gain':['-16'],
};
const localMenu = new Set(['promolecule-property','deformation-property','combine-wavefunctions','native-grid-data','adndp-orbitals','basins-cubes','excitation-fields','charge-transfer-density',
  'nto-fields','excited-natural-orbitals','density-polarization','averaged-nci','hirshfeld-becke','averaged-igm','dispersion-density',
  'finite-difference-fukui','fukui-potentials','ets-nocv','polarizability-density','icss','orbital-density-fitting','domain-mask','stm','ita-research','information-gain']);
const verifiedCustomCube = new Set(['combine-wavefunctions','becke-weight','hirshfeld-weight','basins-cubes','excitation-fields','nto-fields',
  'native-grid-data','promolecule-property','deformation-property','domain-mask',
  'native-cube-conversion','adndp-orbitals','charge-transfer-density','excited-natural-orbitals','density-polarization','averaged-nci',
  'hirshfeld-becke','averaged-igm','finite-difference-fukui','fukui-potentials','ets-nocv','polarizability-density',
  'orbital-density-fitting','stm','ita-research','information-gain']);
const other = primaryOther.map(([id,label,menu,group,source,outputs,requirement]):GridCatalogueItem => ({
  id,label,menu,group,source,outputs,requirement,defaultNativePrefix:defaultPrefix[id],parameters:[],grid:source==='cube' ? 'existing' : 'native',
  execution:workflows.has(id) ? 'dedicated-workflow' : 'native-prompts',
  evidence:verifiedCustomCube.has(id) ? 'native-cube' : localMenu.has(id) ? 'native-menu' : 'reference-source',
}));

export const gridGenerationCatalogue: readonly GridCatalogueItem[] = [...direct5, ...interactionItems, ...directSpecial, ...other];

export function gridGenerationCatalogueItem(spec: GridFunctionRequest): GridCatalogueItem | undefined {
  const id = spec.route === 'main5' ? String(spec.function) : spec.route === 'interaction' ? interactionIds[spec.function]
    : spec.route === 'native' ? spec.recipe : spec.route === 'custom' ? spec.catalogueId ?? 'custom' : spec.route;
  return gridGenerationCatalogue.find(entry => entry.id === id);
}

interface NativeCubeDefinition {
  label: string;
  unit: string | null;
  kind: ScalarFieldFunction;
  coverage: 'full-grid' | 'unknown';
  nativeFunction?: number;
}

export function gridNativeCubeDefinition(spec: GridNativeCubeRequest, fileName: string): NativeCubeDefinition {
  const file = fileName.toLowerCase();
  const material = (label:string, unit:string|null, kind:ScalarFieldFunction='external'):NativeCubeDefinition => ({label,unit,kind,coverage:'full-grid'});
  if (spec.recipe === 'dual-function') {
    const number = file === 'func1.cub' ? spec.options.firstFunction : spec.options.secondFunction;
    const field = gridGenerationFunctions.find(item => item.number === number);
    return { ...material(field?.label ?? fileName, field?.unit ?? null, field?.kind), nativeFunction:number,
      coverage:[13,14,24,100].includes(number) ? 'unknown' : 'full-grid' };
  }
  if (spec.recipe === 'surface-grid') {
    if (file === 'surf.cub') return material('分子表面密度格点', 'e/bohr^3', 'electron-density');
    if (spec.options.mapping === 'esp') return material('表面网格 ESP', 'hartree/e', 'esp');
    if (spec.options.mapping === 'alie') return material('表面网格 ALIE', 'hartree', 'alie');
  } else if (spec.recipe === 'ow-fukui') {
    const labels:Record<string,string> = {'ow_f+.cub':'轨道加权 Fukui f⁺','ow_f-.cub':'轨道加权 Fukui f⁻','ow_f0.cub':'轨道加权 Fukui f⁰','ow_dd.cub':'轨道加权双描述符'};
    return material(labels[file] ?? fileName, 'bohr^-3');
  } else if (spec.recipe === 'vdw-components') {
    return material(file === 'repul.cub' ? '排斥势' : file === 'disp.cub' ? '色散势' : '范德华势', 'kcal/mol');
  } else if (spec.recipe === 'free-volume') {
    return material(file === 'free_prim.cub' ? '自由区域 · 原始' : '自由区域 · 平滑', '1');
  }
  return { ...material(fileName,null,'unknown'), coverage:'unknown' };
}
