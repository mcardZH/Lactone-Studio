import catalog from '../../../desktop/net-catalog.json';
import type { PesNetMethod } from '../../modeling/pes/contracts';
import {
  NET_ELEMENTS_AIMNET14,
  NET_ELEMENTS_CHNO,
  NET_ELEMENTS_H_TO_BI,
  NET_ELEMENTS_H_TO_NO,
  NET_ELEMENTS_OMAT89,
} from './NetPeriodicTable';

export const netModelFamilies = {
  molecule: [['organic', '有机分子与反应'], ['mixed', '离子、非共价与金属配位'], ['bare', '中性孤立结构与裸金属簇']],
  periodic: [['bulk', '无机体相与大超胞'], ['crystal', '分子晶体'], ['mof', '干 MOF'], ['surface', '干金属表面']],
} as const;
export type NetModelDomain = keyof typeof netModelFamilies;

export type NetSpeedTier = '极快' | '快' | '中' | '较慢';

export interface NetModelProfile {
  fullName: string;
  date: string;
  size: string;
  dataset: string;
  functional: string;
  speedTier: NetSpeedTier;
  speedHint: string;
  chargeAccepted: boolean;
  chargeText: string;
  spinAccepted: boolean;
  spinText: string;
  elements: readonly number[];
  elementSummary: string;
  scopeSummary: string;
  systemTags: readonly string[];
  dispersionRule: string;
  citation: string;
}

export const netModelProfiles: Readonly<Record<string, NetModelProfile>> = {
  'aimnet2-wb97m-d3': {
    fullName: 'AIMNet2 通用 (aimnet2-wb97m-d3)',
    date: '2023-07 预印 · 2025 Chem. Sci.',
    size: '~2.21M · 8.43 MiB',
    dataset: '约 2,000 万闭壳构型',
    functional: 'ωB97M-D3 / def2-TZVPP',
    speedTier: '极快',
    speedHint: 'RTX 5080 热态 1.1 → 3.5 ms（10→1200 原子）',
    chargeAccepted: true,
    chargeText: '接受电荷 q',
    spinAccepted: false,
    spinText: '仅闭壳 (M=1)',
    elements: NET_ELEMENTS_AIMNET14,
    elementSummary: '14 主族（H, B, C, N, O, F, Si, P, S, Cl, As, Se, Br, I）',
    scopeSummary: '闭壳有机分子的极速日常主力，14 种主族元素跑优化、构象搜索、扫描和频率只需几毫秒。简单弱相互作用初筛可尝试；但不要用于开壳自由基（改用 NSE）、成断键过渡态（改用 rxn）、金属或周期晶体。',
    systemTags: ['闭壳有机分子', '带电有机离子', '14 主族分子'],
    dispersionRule: '内置 ωB97M-D3(BJ)（固定开，不可叠加外加 D3）',
    citation: 'Anstine et al., Chem. Sci. 2025, DOI: 10.1039/D4SC08572H（引用 337）',
  },
  'aimnet2-nse': {
    fullName: 'AIMNet2-NSE (aimnet2-nse)',
    date: '2025-08 预印 · 2026 Angew. Chem.',
    size: '~2.24M · 8.55 MiB',
    dataset: '约 3,300 万+（含 1,300 万自由基）',
    functional: 'UωB97M-D3(BJ) / def2-TZVPP',
    speedTier: '极快',
    speedHint: 'RTX 5080 热态 3.7 → 6.2 ms（10→1200 原子）',
    chargeAccepted: true,
    chargeText: '接受电荷 q',
    spinAccepted: true,
    spinText: '接受自旋 M',
    elements: NET_ELEMENTS_AIMNET14,
    elementSummary: '14 主族（H, B, C, N, O, F, Si, P, S, Cl, As, Se, Br, I）',
    scopeSummary: '专为有机自由基与自由基离子打造的极速势，同时支持电荷和自旋多重度，主攻固定多重度开壳体系。常规自由基扫描和频率可尝试；但不要用于过渡金属配合物、自旋交叉/多参考态或周期晶体。',
    systemTags: ['有机自由基', '自由基离子', '开壳主族分子'],
    dispersionRule: '内置 ωB97M-D3(BJ)（固定开，不可叠加外加 D3）',
    citation: 'Kalita et al., Angew. Chem. Int. Ed. 2026, DOI: 10.1002/anie.202516763（引用 31）',
  },
  'aimnet2-rxn': {
    fullName: 'AIMNet2-rxn (aimnet2-rxn)',
    date: '2025-06 预印 · 2026 Sci. Adv.',
    size: '~2.21M · 8.43 MiB',
    dataset: '约 469 万 CHNO 反应路径/TS',
    functional: 'ωB97M / def2-TZVPP + D3(BJ)',
    speedTier: '极快',
    speedHint: 'RTX 5080 热态 2.9 → ~5.2 ms（10→1200 原子）',
    chargeAccepted: false,
    chargeText: '仅中性 (q=0)',
    spinAccepted: false,
    spinText: '仅闭壳 (M=1)',
    elements: NET_ELEMENTS_CHNO,
    elementSummary: '4 元素（仅 C, H, N, O）',
    scopeSummary: '由 469 万条路径专训的 CHNO 成断键反应专家，主攻中性闭壳有机成断键与过渡态搜索，极速极稳。气相反应趋势初筛可尝试；但不要用于含 S/P/卤素/金属体系、带电反应或自由基反应（请改用 OrbMol-v2）。',
    systemTags: ['中性闭壳 CHNO', '有机反应体系'],
    dispersionRule: '固定附加 ωB97M-D3(BJ)（无需外加）',
    citation: 'Anstine et al., Sci. Adv. 2026, DOI: 10.1126/sciadv.aea1557（引用 32）',
  },
  'aimnet2-auto': {
    fullName: 'AIMNet2-auto（自动分流）',
    date: '2025 / 2026（复用通用与 NSE）',
    size: '无独立权重（复用上两份）',
    dataset: '约 2,000 万–3,300 万构型',
    functional: '(U)ωB97M-D3(BJ) / def2-TZVPP',
    speedTier: '极快',
    speedHint: '同所选权重（RTX 5080 热态 1.1–6.2 ms）',
    chargeAccepted: true,
    chargeText: '接受电荷 q',
    spinAccepted: true,
    spinText: '自动分流 M',
    elements: NET_ELEMENTS_AIMNET14,
    elementSummary: '14 主族（H, B, C, N, O, F, Si, P, S, Cl, As, Se, Br, I）',
    scopeSummary: '14 主族分子的省心自动分流入口——闭壳自动走「通用」、开壳自动切「NSE」，适合闭壳与开壳混跑场景。日常快速摸底结构都可尝试；但不要用于 CHNO 过渡态路径（请直选 rxn）、金属配合物或周期体系。',
    systemTags: ['闭壳/开壳有机分子', '带电有机体系', '14 主族分子'],
    dispersionRule: '沿用实际选中权重内置 ωB97M-D3(BJ)',
    citation: 'Anstine et al., Chem. Sci. 2025 / Kalita et al., Angew. Chem. 2026',
  },
  'orbmol-v2': {
    fullName: 'OrbMol-v2 (orbmol-v2)',
    date: '2026-05 发布',
    size: '~25.9M · 98.76 MiB',
    dataset: '超 1.08 亿（OMol25 + OPoly26）',
    functional: 'ωB97M-V / def2-TZVPD',
    speedTier: '快',
    speedHint: 'RTX 5080 热态 7.0 → 66.4 ms（10→1200 原子）',
    chargeAccepted: true,
    chargeText: '接受电荷 q',
    spinAccepted: true,
    spinText: '接受自旋 M',
    elements: NET_ELEMENTS_H_TO_BI,
    elementSummary: '83 元素（H–Bi，含 15 镧系，不含锕系与 Rn）',
    scopeSummary: '超 1 亿构型喂出来的 83 元素分子全能主力，支持电荷与自旋且自带 VV10 色散，主攻离子、非共价、聚合物、含 S/P/卤素反应及单核过渡金属/镧系配合物，与 AnySolv 同泛函绝配。多核金属团簇几何初筛可尝试；但不要用于含锕系/Rn 体系（改用 PET-MAD）、周期晶体或团簇定稿能量。',
    systemTags: ['有机与离子体系', '非共价复合物', '聚合物', '过渡金属配合物', '镧系配合物'],
    dispersionRule: '训练自带 VV10 非局域色散（禁外加 D3）',
    citation: 'Orbital Materials 2026（架构 ORB-v3 arXiv:2504.06231 引 315 · OMol25 引 466）',
  },
  'pet-mad-1.6-xs': {
    fullName: 'PET-MAD-1.6 XS (pet-mad-1.6-xs)',
    date: '2025-03 v1 · 2026-03 MAD-1.6',
    size: '~4.5M · 20.32 MiB',
    dataset: 'OMat24 >1.1 亿 + 36.3 万全电子微调',
    functional: '全电子 r²SCAN (meta-GGA)',
    speedTier: '极快',
    speedHint: 'RTX 5080 热态 4.2 → 19.6 ms（4096 原子 ~60 ms）',
    chargeAccepted: false,
    chargeText: '电荷固定训练态',
    spinAccepted: false,
    spinText: '自旋固定训练态',
    elements: NET_ELEMENTS_H_TO_NO,
    elementSummary: '102 元素（H–No，全镧系 + 全锕系 + Rn=86）',
    scopeSummary: '102 元素全周期表极速通吃势，唯一同时覆盖固定晶胞与中性孤立分子/团簇，主攻含镧锕系/Rn@MOF 重元素、裸金属团簇与数千原子大超胞。跨材料/分子的 r²SCAN 级快速探索都可尝试；但不要用于带电离子/自由基（不读电荷自旋），重元素配合物定稿须用 DFT 复核。',
    systemTags: ['镧系/锕系重元素', 'Rn@MOF', '裸金属团簇', '跨晶胞/中性分子'],
    dispersionRule: '默认外加 r²SCAN-D3(BJ)（软件内默认开，可按需手关）',
    citation: 'Mazitov et al., Nat. Commun. 2025（引 201）；Malosso et al., arXiv:2603.02089（引 30）',
  },
  'pet-mad-1.6-s': {
    fullName: 'PET-MAD-1.6 S', date: '2026-03 MAD-1.6', size: '108.2 MiB',
    dataset: 'OMat 预训练和 MAD-1.6', functional: '全电子 r²SCAN', speedTier: '中',
    speedHint: '分子与周期可选进阶档', chargeAccepted: false, chargeText: '使用训练电子态',
    spinAccepted: false, spinText: '使用训练电子态', elements: NET_ELEMENTS_H_TO_NO,
    elementSummary: '102 元素（H–No）', scopeSummary: '适用于中性闭壳分子、体相、表面与界面，可用于变晶优化。',
    systemTags: ['中性分子', '体相', '表面与界面'], dispersionRule: '默认外加 r²SCAN-D3(BJ)，可关闭',
    citation: 'Malosso 等，arXiv:2603.02089。',
  },
  'pet-omol-s': {
    fullName: 'PET-OMol-S', date: 'v1.0.0', size: '109.2 MiB', dataset: 'OMol25',
    functional: 'ωB97M-V/def2-TZVPD', speedTier: '快',
    speedHint: 'RTX 5080 热态约 7–19 ms（19–343 原子代表构型）',
    chargeAccepted: true, chargeText: '接受总电荷', spinAccepted: true, spinText: '接受自旋多重度',
    elements: NET_ELEMENTS_H_TO_BI, elementSummary: '83 元素（H–Bi）',
    scopeSummary: '非周期分子，支持带电与开壳层。可选 AnySolv 或 Δ-ALPB。',
    systemTags: ['分子', '离子', '自由基'], dispersionRule: '训练包含 VV10，禁叠加 D3',
    citation: 'Lab-COSMO UPET 与 Levine 等 OMol25，arXiv:2505.08762。',
  },
  'orb-v3-omat': {
    fullName: 'ORB-v3 Conservative OMat (orb-v3-omat)',
    date: '2025-04 预印本',
    size: '~25.5M · 97.37 MiB',
    dataset: 'OMat24 超 1.1 亿无机构型',
    functional: 'VASP PBE / PBE+U',
    speedTier: '中',
    speedHint: 'RTX 5080 热态 7.5 → 126.8 ms（10→1200 原子）',
    chargeAccepted: false,
    chargeText: '电荷固定训练态',
    spinAccepted: false,
    spinText: '自旋固定训练态',
    elements: NET_ELEMENTS_OMAT89,
    elementSummary: '89 元素（H–Bi + Ac–Pu，无 Rn 与 Am 后元素）',
    scopeSummary: '超 1.1 亿 VASP 数据训练的常规无机晶体默认主力，覆盖 89 元素，主攻无机体相、合金、半导体、氧化物、点缺陷与 Li/Na 离子迁移。常规表面松弛与局部频率初筛可尝试；但不要用于孤立分子、需设电荷/自旋的体系、含 Rn/次锕系或软分子晶体。',
    systemTags: ['无机体相', '合金与半导体', '氧化物与缺陷', '离子导体'],
    dispersionRule: '默认外加 PBE-D3(BJ)（软件内默认开，致密无机体相可按需手关）',
    citation: 'Rhodes et al., arXiv:2504.06231（2025，引用 315）',
  },
  'mace-mh1-omat-pbe': {
    fullName: 'MACE-MH-1 / OMat-PBE',
    date: '2025-10 预印本',
    size: '56.47 MiB（与 OC20 共用）',
    dataset: 'OMat24 ~1 亿底座 + 1,000 万回放',
    functional: 'VASP PBE / PBE+U',
    speedTier: '中',
    speedHint: 'RTX 5080 热态 5.9 → 196.0 ms（10→1200 原子）',
    chargeAccepted: false,
    chargeText: '电荷固定训练态',
    spinAccepted: false,
    spinText: '自旋固定训练态',
    elements: NET_ELEMENTS_OMAT89,
    elementSummary: '89 元素（H–Bi + Ac–Pu）',
    scopeSummary: '表面吸附、异相界面与干 MOF 的头号主力，覆盖 89 元素，比常规体相势更稳于表面催化台阶、二维材料与多孔框架吸附（默认开启 PBE-D3(BJ)，可按需手关）。常规体相交叉验证也可尝试；但不要用于孤立分子、含 Rn/次锕系或需传自由电荷/自旋的极化分子晶体。',
    systemTags: ['表面吸附体系', '异相催化界面', '二维材料', '固–固界面', '干 MOF'],
    dispersionRule: '默认外加 PBE-D3(BJ)（软件内默认开，吸附/界面/MOF 建议保持开启，可按需手关）',
    citation: 'Batatia et al., arXiv:2510.25380（2025，引用 125）',
  },
  'mace-mh1-oc20': {
    fullName: 'MACE-MH-1 / OC20',
    date: '2025-10 预印本',
    size: '0 额外体积（共用 MH-1 权重）',
    dataset: '共享底座 + 200 万 OC20 帧',
    functional: 'VASP RPBE（MP-PBE E₀ 对齐）',
    speedTier: '中',
    speedHint: 'RTX 5080 热态 5.7 → 174.7 ms（10→1200 原子）',
    chargeAccepted: false,
    chargeText: '电荷固定训练态',
    spinAccepted: false,
    spinText: '自旋固定训练态',
    elements: NET_ELEMENTS_OMAT89,
    elementSummary: '共享 89 元素底座 · OC20 精调 55 金属表面与 C/H/N/O 小吸附物（缺含硫等）',
    scopeSummary: '与 OMat-PBE 共用权重的干金属催化表面专攻头，基于 RPBE 泛函，主攻低指数金属表面常见 C/H/N/O 小分子化学吸附与势垒对照。适合与 OMat-PBE 双头对照看势垒上下界；但不要用于无机体相/MOF、含硫等非 OC20 吸附物，且严禁叠加 D3(BJ)（仅限 RPBE-D3(0)）。',
    systemTags: ['干金属催化表面', 'C/H/N/O 小吸附物'],
    dispersionRule: '默认外加 RPBE-D3(0)（软件内默认开，严禁套用 D3(BJ)，裸 RPBE 势垒可按需手关）',
    citation: 'Batatia et al., arXiv:2510.25380（2025，引用 125）',
  },
  'mace-polar-1-m': {
    fullName: 'MACE-POLAR-1-M (mace-polar-1-m)',
    date: '2026-02 预印本',
    size: 'Medium · 64.98 MiB',
    dataset: 'OMol25 约 1 亿构型',
    functional: 'ωB97M-V / def2-TZVPD（显式极化）',
    speedTier: '较慢',
    speedHint: 'RTX 5080 热态 65.8 → 299.0 ms（显存较重，1200 原子 ~15.5 GiB）',
    chargeAccepted: true,
    chargeText: '接受整胞 q',
    spinAccepted: true,
    spinText: '接受整胞 M',
    elements: NET_ELEMENTS_H_TO_BI,
    elementSummary: '83 元素（H–Bi，含 15 镧系，不含锕系与 Rn）',
    scopeSummary: '唯一支持整胞电荷与自旋的高精极化周期势（自带 VV10），主攻中性分子晶体堆积、晶格能、周期水与有机盐等强极化凝聚相。盐/共晶多晶型能序初筛可尝试（定稿建议另核）；但不要用于无机金属/氧化物催化体相，小显存机器也别拿它跑千原子大超胞（显存偏重）。',
    systemTags: ['有机分子晶体', '共晶与有机盐', '周期水', '强极化凝聚相'],
    dispersionRule: '训练自带 VV10 非局域色散（禁外加 D3）',
    citation: 'Batatia et al., arXiv:2602.19411（2026，引用 108）',
  },
};

export const anysolvLeadProfile = {
  scopeSummary: '专为气相分子 NET 外挂的 SMD 级神经溶剂层，直接输出溶剂化能与保守力，主攻水相/有机溶剂中的带电反应、pKa、氧化电位与溶液构象，与 OrbMol-v2 同泛函绝配。179 种溶剂及自定义溶剂趋势评估都可尝试；但不要用于周期晶体、含 Z=84–86 元素（改用 Δ-ALPB），也别重复加第二份 D3。',
  systemTags: ['溶液相有机分子', '溶液离子与自由基', '溶液金属配合物'] as const,
};

export const netAssetToPrimaryProfile: Readonly<Record<string, NetModelProfile>> = {
  'pet-mad-1.6-xs': netModelProfiles['pet-mad-1.6-xs'],
  'pet-mad-1.6-s': netModelProfiles['pet-mad-1.6-s'],
  'pet-omol-s': netModelProfiles['pet-omol-s'],
  'orb-v3-omat': netModelProfiles['orb-v3-omat'],
  'mace-polar-1-m': netModelProfiles['mace-polar-1-m'],
  'mace-mh-1': netModelProfiles['mace-mh1-omat-pbe'],
  aimnet2: netModelProfiles['aimnet2-wb97m-d3'],
  'aimnet2-nse': netModelProfiles['aimnet2-nse'],
  'aimnet2-rxn': netModelProfiles['aimnet2-rxn'],
  'orbmol-v2': netModelProfiles['orbmol-v2'],
};

const modelFacts: Record<string, { training: string; input: string; parameters: string; citation: string }> = {
  'pet-omol-s': {training:'OMol25 分子数据，ωB97M-V/def2-TZVPD。',input:'非周期分子，传总电荷和多重度。',
    parameters:'S 档，权重 109.2 MiB',citation:'Lab-COSMO UPET；OMol25 arXiv:2505.08762。'},
  'pet-mad-1.6-s': {training:'OMat 预训练和 MAD-1.6 全电子 r²SCAN 微调。',
    input:'周期晶胞或中性闭壳分子，使用训练态。',parameters:'S 档，权重 108.2 MiB',citation:'Malosso 等，arXiv:2603.02089。'},
  'aimnet2-auto': { training: '沿用通用或 NSE 权重。', input: '气相分子，传总电荷与多重度，按多重度选择权重。',
    parameters: '与实际选中的权重相同', citation: 'Anstine 等，Chem. Sci. 2025 或 Kalita 等，Angew. Chem. 2026。' },
  'aimnet2-wb97m-d3': { training: '约 2,000 万个闭壳中性及带电结构，14 种主族元素，ωB97M-D3/def2-TZVPP。',
    input: '非周期，接受总电荷，闭壳单重态。', parameters: '约 221 万', citation: 'Anstine 等，Chem. Sci. 2025，10.1039/D4SC08572H。' },
  'aimnet2-nse': { training: '约 3,300 万个闭壳、自由基和双重态反应结构，UωB97M-D3(BJ)/def2-TZVPP。',
    input: '非周期，接受总电荷与多重度。', parameters: '约 224 万', citation: 'Kalita 等，Angew. Chem. 2026，10.1002/anie.202516763。' },
  'aimnet2-rxn': { training: '约 469 万个 CHNO 端点、反应路径、鞍点和路径外结构，ωB97M/def2-TZVPP。',
    input: '非周期，仅中性闭壳 CHNO。', parameters: '约 221 万', citation: 'Anstine 等，Sci. Adv. 2026，10.1126/sciadv.aea1557。' },
  'orbmol-v2': { training: 'OMol25 与 OPoly26，覆盖分子、配位、非共价及聚合物样例，ωB97M-V/def2-TZVPD。',
    input: '非周期，传总电荷与多重度。', parameters: '约 2,590 万', citation: 'Orbital Materials，OrbMol-v2，2026。' },
  'orb-v3-omat': { training: 'OMat24，超过 1 亿无机材料构型，VASP PBE/PBE+U。', input: '固定晶胞，使用权重训练态。',
    parameters: '约 2,550 万', citation: 'Rhodes 等，arXiv:2504.06231，2025。' },
  'mace-polar-1-m': { training: 'OMol25 分子数据，ωB97M-V/def2-TZVPD，包含长程多极与极化模型。',
    input: '固定分子晶胞，整胞总电荷与多重度。', parameters: 'Medium，2 层，6 Å 截断', citation: 'Batatia 等，arXiv:2602.19411，2026。' },
  'mace-mh1-omat-pbe': { training: 'OMat24 预训练并在多头模型中回放无机结构，VASP PBE/PBE+U。', input: '固定晶胞，使用权重训练态。',
    parameters: '与 OC20 共用一个权重', citation: 'Batatia 等，arXiv:2510.25380，2025。' },
  'mace-mh1-oc20': { training: '共享 OMat 底座，OC20 头学习干表面与小吸附物的 VASP RPBE 标签。', input: '固定晶胞，使用权重训练态。',
    parameters: '与 OMat PBE 共用一个权重', citation: 'Batatia 等，arXiv:2510.25380，2025。' },
  'pet-mad-1.6-xs': { training: 'OMat 预训练，再用 MAD-1.6 的 362,646 个全电子 r²SCAN 构型微调，覆盖 H–No。',
    input: '固定晶胞或中性孤立结构，使用权重训练态。', parameters: '约 450 万', citation: 'Malosso 等，arXiv:2603.02089，2026。' },
};

// Literature snapshot from the 2026-12-01 NET selection handoff.
export const netModelPublicationFacts: Readonly<Record<string, string>> = {
  'aimnet2-wb97m-d3': '2023-07 预印本，2025 见刊 · 337 次',
  'aimnet2-nse': '2025-08 预印本，2026 见刊 · 31 次',
  'aimnet2-rxn': '2025-06 预印本，2026 见刊 · 32 次',
  'orbmol-v2': '2026-05 发布 · ORB-v3 315 次，OMol25 466 次',
  'orb-v3-omat': '2025-04 预印本 · 315 次',
  'mace-polar-1-m': '2026-02 预印本 · 108 次',
  'mace-mh1-omat-pbe': '2025-10 预印本 · 125 次',
  'mace-mh1-oc20': '2025-10 预印本 · 125 次',
  'pet-mad-1.6-xs': 'MAD-1.6 2026-03 预印本 · 30 次',
};

const evidence: Record<string, { group: string; chemistry: string; tasks: string; reference: string; timing: string; isolated?: true }> = {
  'pet-omol-s': {group:'mixed',chemistry:'分子、离子和自由基，使用总电荷与自旋多重度。',
    tasks:'单点能 · OPT · 构象 · 数值 Hessian',reference:'OMol25 ωB97M-V/def2-TZVPD，包含 VV10。',
    timing:'RTX 5080 热态约 7–19 ms（19–343 原子代表构型）。'},
  'pet-mad-1.6-s': {group:'bulk',chemistry:'中性分子、体相、表面与界面，覆盖 H–No。',
    tasks:'单点能 · OPT · 变晶优化 · SCAN · 数值 Hessian',reference:'MAD-1.6 全电子 r²SCAN，可加 r²SCAN-D3(BJ)。',
    timing:'可选 S 档；根据原子数和晶胞计算，XS 仍为快档。'},
  'aimnet2-auto': { group: 'organic', chemistry: '按多重度在 AIMNet2 通用与 NSE 间自动分流。', tasks: 'OPT · 构象 · ASE 高温 MD',
    reference: '实际求值权重按运行快照记录。', timing: 'RTX 5080 热态 E/G 1.1–6.2 ms（10→1200 原子）。' },
  'aimnet2-wb97m-d3': { group: 'organic', chemistry: '闭壳有机分子极速主力（中性及带电）。', tasks: 'OPT · 构象 · SCAN · 完整解析 Hessian / Freq',
    reference: 'ωB97M-D3/def2-TZVPP，通用有机参考。', timing: 'RTX 5080 热态 1.1–3.5 ms；12 原子完整 H 0.144 s。' },
  'aimnet2-nse': { group: 'organic', chemistry: '固定多重度的有机自由基与自由基离子。', tasks: 'OPT · SCAN · 路径 · 完整解析 Hessian / Freq',
    reference: 'UωB97M-D3(BJ)/def2-TZVPP 开壳层训练域。', timing: 'RTX 5080 热态 3.7–6.2 ms；12 原子完整 H 0.132 s。' },
  'aimnet2-rxn': { group: 'organic', chemistry: '中性闭壳 CHNO 成断键反应与过渡态。', tasks: 'OPT · SCAN · CI-NEB / FSM / GSM · TS · 完整 H / Freq · IRC',
    reference: 'ωB97M/def2-TZVPP + D3(BJ) CHNO 反应域。', timing: 'RTX 5080 热态 2.9–5.2 ms；12 原子完整 H 0.152 s。' },
  'orbmol-v2': { group: 'mixed', chemistry: '离子、非共价、聚合物、过渡金属/镧系配合物广谱主力。',
    tasks: 'OPT · 构象筛选 · SCAN · 完整 H / Freq（水相 TS 振型定稿需 DFT 核验）', reference: 'ωB97M-V/def2-TZVPD（与 AnySolv 完完全全同泛函）。',
    timing: 'RTX 5080 热态 7.0–66.4 ms；48 原子完整 H 9.03 s。' },
  'orb-v3-omat': { group: 'bulk', chemistry: '无机体相、合金、半导体、氧化物、缺陷与离子迁移主力。', tasks: 'OPT · SCAN · 路径 · 活动 Hessian / Freq',
    reference: 'VASP PBE/PBE+U 无机训练域。', timing: 'RTX 5080 热态 7.5–126.8 ms；Si 64 原子 18 自由度活动 H 0.584 s。' },
  'pet-mad-1.6-xs': { group: 'bulk', chemistry: '全周期表 102 元素（含全镧系/锕系/Rn）跨界极速势，兼顾大超胞与裸金属簇。',
    tasks: '单点能 · OPT · ASE MD · 构象 · SCAN · CI-NEB / TS / IRC · 数值 H / Freq',
    reference: 'OMat24 预训练 + MAD-1.6 全电子 r²SCAN 微调。',
    timing: 'RTX 5080 热态 4.2–19.6 ms；Si 4,096 原子裸势连续 E/G 约 60 ms。' },
  'mace-polar-1-m': { group: 'crystal', chemistry: '分子晶体/共晶堆积、周期水与极化凝聚相高精主力。',
    tasks: 'OPT · SCAN · CI-NEB / FSM / GSM · TS · 活动 H / Freq · IRC', reference: 'ωB97M-V/def2-TZVPD，显式可极化多极矩，接受整胞 q/M。',
    timing: 'RTX 5080 热态 65.8–299.0 ms；36 原子 18 自由度活动 H 3.67 s。' },
  'mace-mh1-omat-pbe': { group: 'mof', chemistry: '表面分子吸附、催化台阶、二维材料、固–固界面与干 MOF 主力。', tasks: 'OPT · SCAN · 路径 · 活动 Hessian / Freq',
    reference: 'VASP PBE/PBE+U，与 OC20 共用权重文件。', timing: 'RTX 5080 热态 5.9–196.0 ms；MOF-5 106 原子 18 自由度活动 H 0.699 s。' },
  'mace-mh1-oc20': { group: 'surface', chemistry: '干低指数金属催化表面吸附与势垒二线对照头。', tasks: 'OPT · SCAN · 路径 · 活动 Hessian / Freq',
    reference: 'VASP RPBE（仅限外加 RPBE-D3(0)，严禁 D3(BJ)）。', timing: 'RTX 5080 热态 5.7–174.7 ms（GPU 主势 + 后台 CPU D3(0)）。' },
};

type Method = { assetId: string; scope: string; label: string; head?: string; openShellAssetId?: string; retired?: boolean };
const methods: Readonly<Record<string, Method>> = catalog.methods;
type CatalogWeight = {
  label: string; bytes: number; distribution: string; license: string; source?: string; licenseUrl?: string;
  downloadUrl?: string;
  weightVariants?: readonly { source: string; downloadUrl: string }[];
};
export const netModelAssets: Readonly<Record<string, CatalogWeight>> = catalog.assets;

const mh1Variant = netModelAssets['mace-mh-1'].weightVariants?.find(
  variant => new URL(variant.downloadUrl).origin === 'https://huggingface.co',
);
export const netModelMirrorSources: Readonly<Record<string, { label: string; shortHost: string; pageUrl: string; directUrl: string }>> = mh1Variant ? {
  'mace-mh-1': {
    label: '国内镜像 (hf-mirror)',
    shortHost: 'hf-mirror.com/mace-foundations/mace-mh-1',
    pageUrl: 'https://hf-mirror.com' + new URL(mh1Variant.source).pathname,
    directUrl: 'https://hf-mirror.com' + new URL(mh1Variant.downloadUrl).pathname,
  },
} : {};

export const netOverseasDirectAssets: ReadonlySet<string> = new Set([
  'orb-v3-omat',
  'aimnet2',
  'aimnet2-nse',
  'aimnet2-rxn',
]);

export function formatShortSourceUrl(url?: string): string {
  if (!url) return '';
  return url.replace(/^https?:\/\//i, '').replace(/\/tree\/[0-9a-f]{12,}/i, '/tree/…');
}

export const netModelCards = Object.entries(evidence).flatMap(([id, details]) => {
  const method = methods[id];
  if (!method || method.retired) return [];
  const card = {
    ...details,
    ...method,
    facts: modelFacts[id],
    profile: netModelProfiles[id],
    label: method.head ? netModelAssets[method.assetId].label : method.label,
    id: id as PesNetMethod,
  };
  if (id === 'mace-mh1-omat-pbe') return [card, { ...card, group: 'surface' }];
  return method.scope === 'both' ? [{ ...card, scope: 'periodic' }, { ...card, scope: 'molecule', group: 'bare' }] : [card];
});

export function netModelChoiceLabel(id: string) {
  const method = methods[id];
  if (!method) return id;
  return method.head ? `${netModelAssets[method.assetId].label} · ${method.head}` : method.label;
}
