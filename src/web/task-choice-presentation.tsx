import {
  Atom,
  Flame,
  FlaskConical,
  Gauge,
  GitBranch,
  Layers,
  Magnet,
  Mountain,
  Orbit,
  Scale,
  ScanLine,
  ShieldCheck,
  Sparkles,
  Waves,
  Waypoints,
  type LucideIcon,
} from 'lucide-react';
import { TASK_GROUPS } from '../core/tasks';

export const WORKFLOW_TASK_GROUPS = [...TASK_GROUPS, { id: 'dynamics', label: '分子动力学' }] as const;

type TaskDisplay = { label: string; code: string; icon?: LucideIcon; enhancedIcon?: LucideIcon };
const commonTaskDisplay: Readonly<Partial<Record<string, TaskDisplay>>> = {
  trajectory: { label: '结构 / 轨迹', code: 'XYZ' },
  sp: { label: '单点能', code: 'SP', icon: Gauge },
  opt: { label: '结构优化', code: 'Opt', icon: Atom },
  freq: { label: '振动分析', code: 'Freq', icon: Waves },
  optfreq: { label: '优化 + 振动分析', code: 'Opt + Freq', icon: Layers },
  scan: { label: '势能面扫描', code: 'Scan', enhancedIcon: ScanLine },
  ts: { label: '过渡态', code: 'TS', enhancedIcon: Mountain },
  irc: { label: 'IRC 反应路径', code: 'IRC', enhancedIcon: Waypoints },
  neb: { label: 'NEB 路径', code: 'NEB', enhancedIcon: GitBranch },
  td: { label: '垂直激发 / 光谱', code: 'TD / TDA', enhancedIcon: Sparkles },
  tdopt: { label: 'S/T 激发态结构', code: 'S/T Opt / Freq', enhancedIcon: Orbit },
  nmr: { label: 'NMR 屏蔽 / 耦合', code: 'NMR', enhancedIcon: Magnet },
  stable: { label: '波函数稳定性', code: 'Stable', enhancedIcon: ShieldCheck },
  bsse: { label: 'BSSE 校正', code: 'Counterpoise', enhancedIcon: Scale },
  md: { label: '分子动力学', code: 'MD', enhancedIcon: Flame },
};
const inputCombinations: Readonly<Partial<Record<string, TaskDisplay>>> = {
  ts: { label: '过渡态搜索＋频率', code: 'TS + Freq' },
  irc: { label: '双向 IRC', code: 'IRC' },
};

function TaskChoiceAdaptiveIcon({ baseIcon: BaseIcon, enhancedIcon: EnhancedIcon }: { baseIcon: LucideIcon; enhancedIcon?: LucideIcon }) {
  const ActiveIcon = EnhancedIcon ?? BaseIcon;
  return <ActiveIcon size={22} strokeWidth={1.6} />;
}

/** Presentation only. The caller's inventory and availability remain authoritative. */
export function workflowTaskDisplay(task: { id: string; group: string; label: string; code: string }, scene: 'input' | 'results') {
  const key = task.id === 'stability' ? 'stable' : task.id;
  const common = commonTaskDisplay[key];
  const combined = scene === 'input' ? inputCombinations[key] : undefined;
  const display = combined ?? common ?? task;
  const Icon = combined?.icon ?? common?.icon ?? FlaskConical;
  const enhancedIcon = combined?.enhancedIcon ?? common?.enhancedIcon;
  const group = task.group === 'reaction' ? 'path' : task.group === 'property' ? 'properties' : task.group;
  return { group, label: display.label, code: display.code, icon: <TaskChoiceAdaptiveIcon baseIcon={Icon} enhancedIcon={enhancedIcon} /> };
}
