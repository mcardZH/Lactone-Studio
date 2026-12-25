import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronUp, Pencil, Plus, Trash2 } from 'lucide-react';
import type { Structure } from '../../core/types';
import type { TaskSelectionHandle, TaskSelectionIntent } from '../../modeling/contracts';
import type { AnalysisSelectionPort } from '../analysis-selection-intent';
import { AtomSelectionInput } from '../AtomSelectionInput';
import { DismissibleNotice } from '../DismissibleNotice';
import { useTransientLayer } from '../TransientLayer';
import { InputSettingsField, InputSettingsRow, InputSettingsStack } from '../InputSettingsFields';
import { SelectionAddButton, SelectionGroupHeader, SelectionRemoveButton } from '../InteractiveSelectionField';

export type OrbitalShellId = 'total' | 's' | 'p' | 'd' | 'f';
export type OrbitalSubshellId =
  | 'px'
  | 'py'
  | 'pz'
  | 'dxy'
  | 'dxz'
  | 'dyz'
  | 'dz2'
  | 'dx2-y2'
  | 'f0'
  | 'f+1'
  | 'f-1'
  | 'f+2'
  | 'f-2'
  | 'f+3'
  | 'f-3';

export type OrbitalSelectorToken = OrbitalShellId | OrbitalSubshellId;

export const ORBITAL_SHELL_OPTIONS: ReadonlyArray<{ id: OrbitalShellId; label: string }> = [
  { id: 'total', label: 'total（全部轨道）' },
  { id: 's', label: 's' },
  { id: 'p', label: 'p' },
  { id: 'd', label: 'd' },
  { id: 'f', label: 'f' },
];

export const ORBITAL_SUBSHELL_OPTIONS: ReadonlyArray<{
  id: OrbitalSubshellId;
  shell: Exclude<OrbitalShellId, 'total'>;
  label: string;
}> = [
  { id: 'px', shell: 'p', label: 'px' },
  { id: 'py', shell: 'p', label: 'py' },
  { id: 'pz', shell: 'p', label: 'pz' },
  { id: 'dxy', shell: 'd', label: 'dxy' },
  { id: 'dxz', shell: 'd', label: 'dxz' },
  { id: 'dyz', shell: 'd', label: 'dyz' },
  { id: 'dz2', shell: 'd', label: 'dz²' },
  { id: 'dx2-y2', shell: 'd', label: 'dx²-y²' },
  { id: 'f0', shell: 'f', label: 'f0' },
  { id: 'f+1', shell: 'f', label: 'f+1' },
  { id: 'f-1', shell: 'f', label: 'f-1' },
  { id: 'f+2', shell: 'f', label: 'f+2' },
  { id: 'f-2', shell: 'f', label: 'f-2' },
  { id: 'f+3', shell: 'f', label: 'f+3' },
  { id: 'f-3', shell: 'f', label: 'f-3' },
];

export interface OrbitalGroupDefinition {
  id: string;
  /** Short formula symbol such as `G1`, `G2`, `Cu_d`, `Adsorbate`. */
  name: string;
  /** Confirmed ES structure atom IDs when bound to a live structure. */
  atomIds: readonly string[];
  /** Human-editable atom range string (`1-5,8`) synchronized bidirectionally with 3D picking. */
  atomRangeText: string;
  /** Selected shells / sub-shells (`total`, `s`, `p`, `d`, `f`, `px`..`dx2-y2`). */
  orbitals: readonly OrbitalSelectorToken[];
  /** Whether this group's individual curve is plotted on `<ScientificPlot>`. */
  visible: boolean;
  /** Optional display swatch color matching the plot series. */
  color?: string;
}

export interface OrbitalLinearCombination {
  id: string;
  label: string;
  /** Algebraic expression over named groups, e.g. `G1 + G2`, `G1 - G2`, `0.5*G1 + 0.5*G2`. */
  expression: string;
  visible: boolean;
  color?: string;
}

export type OrbitalGroupComposerMode = 'dos' | 'cohp' | 'fatband' | 'ifct';

export interface OrbitalFormulaValidation {
  valid: boolean;
  referencedGroups: string[];
  error?: string;
  /** Evaluates the linear combination given a scalar value per named group. */
  evaluate?(values: Readonly<Record<string, number>>): number;
}

const GROUP_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parses an atom range / element specification (e.g. `1-4,3-6,8` or `Cu,1-2`) against an optional
 * `Structure`, returning sorted, deduplicated 1-based atom indices so overlapping ranges or mixed
 * element+index inputs never double-count atoms.
 */
export function parseOrbitalAtomRangeIndices(raw: string, structure?: Structure | null): number[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const maxAtoms = structure?.atoms.length ?? Number.POSITIVE_INFINITY;
  const indices = new Set<number>();
  for (const token of trimmed.split(/[\s,;，；]+/)) {
    if (!token) continue;
    const rangeMatch = /^(\d+)\s*[-–—~]\s*(\d+)$/.exec(token);
    if (rangeMatch) {
      const start = Math.max(1, Math.min(Number(rangeMatch[1]), Number(rangeMatch[2])));
      const end = Math.min(maxAtoms, Math.max(Number(rangeMatch[1]), Number(rangeMatch[2])));
      for (let i = start; i <= end; i++) indices.add(i);
      continue;
    }
    if (/^\d+$/.test(token)) {
      const n = Number(token);
      if (n >= 1 && n <= maxAtoms) indices.add(n);
      continue;
    }
    if (structure && /^[A-Za-z]{1,2}$/.test(token)) {
      const targetEl = token.toLowerCase();
      structure.atoms.forEach((atom, idx) => {
        if (atom.element.toLowerCase() === targetEl) indices.add(idx + 1);
      });
    }
  }
  return [...indices].sort((a, b) => a - b);
}

/** Formats sorted 1-based atom indices into compact deduplicated range notation (`1-4,8`). */
export function formatOrbitalAtomRangeIndices(indices: readonly number[]): string {
  const unique = [...new Set(indices.filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
  if (!unique.length) return '';
  const parts: string[] = [];
  let start = unique[0];
  let prev = unique[0];
  for (let i = 1; i < unique.length; i++) {
    const cur = unique[i];
    if (cur === prev + 1) {
      prev = cur;
    } else {
      parts.push(start === prev ? String(start) : `${start}-${prev}`);
      start = cur;
      prev = cur;
    }
  }
  parts.push(start === prev ? String(start) : `${start}-${prev}`);
  return parts.join(',');
}

type FormulaToken =
  | { kind: 'num'; value: number }
  | { kind: 'ident'; name: string }
  | { kind: 'op'; op: '+' | '-' | '*' | '/' }
  | { kind: 'lparen' }
  | { kind: 'rparen' };

function tokenizeOrbitalFormula(raw: string): FormulaToken[] {
  const tokens: FormulaToken[] = [];
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '−' || ch === '×' || ch === '÷') {
      const normalized = ch === '−' ? '-' : ch === '×' ? '*' : ch === '÷' ? '/' : ch;
      tokens.push({ kind: 'op', op: normalized as '+' | '-' | '*' | '/' });
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen' });
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let end = i + 1;
      while (end < raw.length && /[0-9.eE+-]/.test(raw[end])) {
        if ((raw[end] === '+' || raw[end] === '-') && !/[eE]/.test(raw[end - 1])) break;
        end++;
      }
      const num = Number(raw.slice(i, end));
      if (!Number.isFinite(num)) throw new Error(`无效数字「${raw.slice(i, end)}」`);
      tokens.push({ kind: 'num', value: num });
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < raw.length && /[A-Za-z0-9_]/.test(raw[end])) end++;
      tokens.push({ kind: 'ident', name: raw.slice(i, end) });
      i = end;
      continue;
    }
    throw new Error(`公式包含不支持的字符「${ch}」`);
  }
  return tokens;
}

/**
 * Pure, safe recursive-descent parser & evaluator for named orbital group linear combinations
 * (e.g. `G1 + G2`, `G1 - G2`, `2*G1 - 0.5*G2`, `(G1 + G2) / 2`). Zero `eval` / `new Function`.
 */
export function evaluateOrbitalGroupFormula(
  expression: string,
  validGroupNames: readonly string[],
): OrbitalFormulaValidation {
  const trimmed = expression.trim();
  if (!trimmed) {
    return { valid: false, referencedGroups: [], error: '请输入组合公式，例如 G1 + G2 或 G1 - G2。' };
  }
  const known = new Set(validGroupNames.map((n) => n.trim()).filter(Boolean));
  try {
    const tokens = tokenizeOrbitalFormula(trimmed);
    if (!tokens.length) return { valid: false, referencedGroups: [], error: '公式为空。' };
    const referenced = new Set<string>();
    let pos = 0;

    type EvalNode = (values: Readonly<Record<string, number>>) => number;

    const parsePrimary = (): EvalNode => {
      const token = tokens[pos];
      if (!token) throw new Error('公式不完整，缺少操作数。');
      if (token.kind === 'num') {
        pos++;
        return () => token.value;
      }
      if (token.kind === 'ident') {
        pos++;
        if (!known.has(token.name)) {
          throw new Error(`未定义的分组「${token.name}」（可用：${[...known].join(', ') || '无'}）。`);
        }
        referenced.add(token.name);
        return (values) => values[token.name] ?? 0;
      }
      if (token.kind === 'lparen') {
        pos++;
        const inner = parseAddSub();
        if (tokens[pos]?.kind !== 'rparen') throw new Error('括号未闭合。');
        pos++;
        return inner;
      }
      throw new Error('公式语法有误。');
    };

    const parseUnary = (): EvalNode => {
      const token = tokens[pos];
      if (token?.kind === 'op' && (token.op === '+' || token.op === '-')) {
        pos++;
        const operand = parseUnary();
        return token.op === '-' ? (values) => -operand(values) : operand;
      }
      return parsePrimary();
    };

    const parseMulDiv = (): EvalNode => {
      let left = parseUnary();
      while (pos < tokens.length) {
        const cur = tokens[pos];
        if (cur.kind !== 'op' || (cur.op !== '*' && cur.op !== '/')) break;
        const op = cur.op;
        pos++;
        const right = parseUnary();
        const prevLeft = left;
        left =
          op === '*'
            ? (values) => prevLeft(values) * right(values)
            : (values) => {
                const denom = right(values);
                return denom === 0 ? Number.NaN : prevLeft(values) / denom;
              };
      }
      return left;
    };

    const parseAddSub = (): EvalNode => {
      let left = parseMulDiv();
      while (pos < tokens.length) {
        const cur = tokens[pos];
        if (cur.kind !== 'op' || (cur.op !== '+' && cur.op !== '-')) break;
        const op = cur.op;
        pos++;
        const right = parseMulDiv();
        const prevLeft = left;
        left =
          op === '+'
            ? (values) => prevLeft(values) + right(values)
            : (values) => prevLeft(values) - right(values);
      }
      return left;
    };

    const ast = parseAddSub();
    if (pos < tokens.length) throw new Error('公式尾部存在多余符号。');
    if (!referenced.size) throw new Error('公式中请至少引用一个已定义分组（如 G1）。');
    return {
      valid: true,
      referencedGroups: [...referenced],
      evaluate: ast,
    };
  } catch (cause) {
    return {
      valid: false,
      referencedGroups: [],
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

export function nextOrbitalGroupName(existing: readonly Pick<OrbitalGroupDefinition, 'name'>[]): string {
  const taken = new Set(existing.map((g) => g.name.trim()));
  let index = 1;
  while (taken.has(`G${index}`)) index++;
  return `G${index}`;
}

export function formatOrbitalSelectionSummary(orbitals: readonly OrbitalSelectorToken[]): string {
  if (!orbitals.length || orbitals.includes('total')) return 'total';
  if (orbitals.length <= 3) return orbitals.join(', ');
  return `${orbitals.slice(0, 2).join(', ')} +${orbitals.length - 2}`;
}

/** Compact multi-select dropdown for orbital shells / sub-shells (replaces full-screen button walls). */
function OrbitalMultiSelectDropdown({
  value,
  disabled,
  label,
  allowSubshells = true,
  onChange,
}: {
  value: readonly OrbitalSelectorToken[];
  disabled?: boolean;
  label: string;
  allowSubshells?: boolean;
  onChange(next: OrbitalSelectorToken[]): void;
}) {
  const [open, setOpen] = useState(false);
  const [showSubshells, setShowSubshells] = useState(false);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | undefined>(undefined);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();

  useTransientLayer({
    open,
    triggerRef,
    contentRef: popoverRef,
    peerGroup: 'analysis-popover',
    onDismiss: (reason) => {
      setOpen(false);
      if (reason === 'escape') triggerRef.current?.focus();
    },
  });

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const ownerDoc = trigger?.ownerDocument;
    const win = ownerDoc?.defaultView;
    if (!trigger || !win) return;

    const updatePosition = () => {
      const rect = trigger.getBoundingClientRect();
      const vw = win.innerWidth;
      const vh = win.innerHeight;
      const estimatedHeight = popoverRef.current?.offsetHeight || (showSubshells ? 260 : 148);
      const estimatedWidth = Math.max(popoverRef.current?.offsetWidth || 260, 248);
      const spaceBelow = vh - rect.bottom - 8;
      const spaceAbove = rect.top - 8;
      const openAbove = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
      const left = Math.max(8, Math.min(rect.left, vw - estimatedWidth - 8));
      const top = openAbove
        ? Math.max(8, rect.top - estimatedHeight - 4)
        : Math.min(vh - 48, rect.bottom + 4);
      const maxHeight = Math.max(120, openAbove ? spaceAbove - 4 : spaceBelow - 4);
      setPopoverStyle({ left, top, maxHeight, overflowY: 'auto' });
    };

    updatePosition();
    win.addEventListener('resize', updatePosition);
    win.addEventListener('scroll', updatePosition, true);
    return () => {
      win.removeEventListener('resize', updatePosition);
      win.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, showSubshells]);

  const toggleToken = (token: OrbitalSelectorToken) => {
    if (token === 'total') {
      onChange(['total']);
      return;
    }
    const withoutTotal = value.filter((item) => item !== 'total');
    const exists = withoutTotal.includes(token);
    const next = exists ? withoutTotal.filter((item) => item !== token) : [...withoutTotal, token];
    onChange(next.length ? next : ['total']);
  };

  const summary = formatOrbitalSelectionSummary(value);

  return (
    <div ref={rootRef} className="es-orbital-multiselect" data-open={open ? 'true' : 'false'}>
      <button
        ref={triggerRef}
        type="button"
        className="es-orbital-multiselect-trigger"
        aria-label={`${label}轨道选择`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={popoverId}
        disabled={disabled}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="es-orbital-multiselect-value">{summary}</span>
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      {open && (() => {
        const content = (
          <div
            ref={popoverRef}
            id={popoverId}
            className={`es-orbital-multiselect-popover${popoverStyle ? ' is-portal' : ''}`}
            style={popoverStyle}
            role="listbox"
            aria-multiselectable="true"
            aria-label={`${label}轨道与子壳层`}
          >
            <div className="es-orbital-multiselect-section">
              <span className="es-orbital-multiselect-heading">主壳层</span>
              <div className="es-orbital-multiselect-grid">
                {ORBITAL_SHELL_OPTIONS.map((opt) => {
                  const checked = value.includes(opt.id);
                  return (
                    <label key={opt.id} className="es-orbital-multiselect-option" data-token={opt.id}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleToken(opt.id)}
                      />
                      <span>{opt.label}</span>
                    </label>
                  );
                })}
              </div>
            </div>
            {allowSubshells && (
              <div className="es-orbital-multiselect-section">
                <button
                  type="button"
                  className="es-orbital-subshell-toggle"
                  aria-expanded={showSubshells}
                  onClick={() => setShowSubshells((prev) => !prev)}
                >
                  {showSubshells ? '收起子壳层（px..dx²-y²）' : '展开子壳层（px..dx²-y² / f）'}
                </button>
                {showSubshells && (
                  <div className="es-orbital-multiselect-grid is-subshell">
                    {ORBITAL_SUBSHELL_OPTIONS.map((opt) => {
                      const checked = value.includes(opt.id);
                      return (
                        <label key={opt.id} className="es-orbital-multiselect-option" data-token={opt.id}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleToken(opt.id)}
                          />
                          <span>{opt.label}</span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        );
        const portalHost = triggerRef.current?.ownerDocument?.body ?? (typeof document !== 'undefined' ? document.body : null);
        return portalHost ? createPortal(content, portalHost) : content;
      })()}
    </div>
  );
}

export type OrbitalGroupComposerDensity = 'compact' | 'comfortable';

export interface OrbitalGroupComposerProps {
  /** Analysis domain context (enables future fat-band / IFCT extension slots without forking). */
  mode?: OrbitalGroupComposerMode;
  /** Vertical layout density: `compact` (default, ~34px single-line rows + single-open editor) or `comfortable` (all rows expanded). */
  density?: OrbitalGroupComposerDensity;
  /** Optional initially expanded group id when `density="compact"`. */
  defaultExpandedGroupId?: string | null;
  title?: string;
  groups: readonly OrbitalGroupDefinition[];
  onGroupsChange(groups: OrbitalGroupDefinition[]): void;
  combinations?: readonly OrbitalLinearCombination[];
  onCombinationsChange?(combinations: OrbitalLinearCombination[]): void;
  /** Live structure for 3D interactive atom picking + index backfill. */
  structure?: Structure | null;
  /** Shared bidirectional capture port returned by `useAnalysisAtomCapture`. */
  selectionPort?: AnalysisSelectionPort;
  /** Alternative task-level 3D selection hook when used outside analysis port. */
  onRequestSelection?: (
    intent: TaskSelectionIntent & { orderedAtoms?: boolean },
  ) => TaskSelectionHandle | void;
  allowSubshells?: boolean;
  allowCombinations?: boolean;
  disabled?: boolean;
  /** Extension slot rendered inside each group row (e.g. fat-band marker weight or IFCT role). */
  renderGroupExtra?(group: OrbitalGroupDefinition, index: number): ReactNode;
  /** Extension slot rendered inside the linear-combination section (e.g. COHP bond pair selector). */
  extraFormulaControls?: ReactNode;
  className?: string;
  testId?: string;
}

/**
 * Unified ES named-group & linear-combination composer for isolated/periodic PDOS, OPDOS, COHP,
 * fat-band, and IFCT workflows (DEC-35 / J-14 F3).
 *
 * Aligns 1:1 with ES PES internal-coordinate scan (`PesScanSettings`) UX:
 * 1. Named groups (`G1`, `G2`, ...) with native `<AtomSelectionInput>` 3D interactive atom picking
 *    and bidirectional `1-5,8` index backfill;
 * 2. Compact multi-select dropdown for orbital shells / sub-shells (zero full-screen button walls);
 * 3. Linear-combination formula strip (`G1 + G2`, `G1 - G2`, quick-insert group/operator tokens);
 * 4. Plot-curve visibility checkboxes synchronized directly with `<ScientificPlot>`.
 */
export function OrbitalGroupComposer({
  mode = 'dos',
  density = 'compact',
  defaultExpandedGroupId = null,
  title,
  groups,
  onGroupsChange,
  combinations = [],
  onCombinationsChange,
  structure = null,
  selectionPort,
  onRequestSelection,
  allowSubshells = true,
  allowCombinations = true,
  disabled = false,
  renderGroupExtra,
  extraFormulaControls,
  className,
  testId,
}: OrbitalGroupComposerProps) {
  const formulaInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const [expandedGroupId, setExpandedGroupId] = useState<string | null>(defaultExpandedGroupId);
  const groupNames = useMemo(() => groups.map((g) => g.name.trim()).filter(Boolean), [groups]);
  const isCompact = density === 'compact';

  const defaultTitle =
    title ??
    (mode === 'cohp'
      ? 'COHP 原子/轨道分组'
      : mode === 'fatband'
        ? '投影能带（Fat-band）分组'
        : mode === 'ifct'
          ? 'IFCT 片段分组'
          : '轨道分组（PDOS / OPDOS）');

  const updateGroup = (id: string, patch: Partial<OrbitalGroupDefinition>) => {
    onGroupsChange(groups.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  };

  const addGroup = () => {
    const name = nextOrbitalGroupName(groups);
    const id = `orb-group-${Date.now().toString(36)}-${groups.length + 1}`;
    onGroupsChange([
      ...groups,
      {
        id,
        name,
        atomIds: [],
        atomRangeText: '',
        orbitals: ['total'],
        visible: true,
      },
    ]);
    if (isCompact) setExpandedGroupId(id);
  };

  const removeGroup = (id: string) => {
    if (expandedGroupId === id) setExpandedGroupId(null);
    onGroupsChange(groups.filter((item) => item.id !== id));
  };

  const updateCombination = (id: string, patch: Partial<OrbitalLinearCombination>) => {
    if (!onCombinationsChange) return;
    onCombinationsChange(combinations.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  };

  const addCombination = () => {
    if (!onCombinationsChange) return;
    const defaultExpr =
      groupNames.length >= 2 ? `${groupNames[0]} + ${groupNames[1]}` : groupNames[0] ?? '';
    const nextIdx = combinations.length + 1;
    onCombinationsChange([
      ...combinations,
      {
        id: `orb-combo-${Date.now().toString(36)}-${nextIdx}`,
        label: `组合 ${nextIdx}`,
        expression: defaultExpr,
        visible: true,
      },
    ]);
  };

  const removeCombination = (id: string) => {
    if (!onCombinationsChange) return;
    onCombinationsChange(combinations.filter((item) => item.id !== id));
  };

  const insertToken = (comboId: string, token: string) => {
    const combo = combinations.find((item) => item.id === comboId);
    if (!combo) return;
    const input = formulaInputRefs.current[comboId];
    const start = input?.selectionStart ?? combo.expression.length;
    const end = input?.selectionEnd ?? start;
    const nextExpr = combo.expression.slice(0, start) + token + combo.expression.slice(end);
    updateCombination(comboId, { expression: nextExpr });
    requestAnimationFrame(() => {
      input?.focus();
      input?.setSelectionRange(start + token.length, start + token.length);
    });
  };

  return (
    <div
      className={`es-orbital-group-composer${isCompact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}
      data-testid={testId ?? 'es-orbital-group-composer'}
      data-composer-mode={mode}
      data-composer-density={density}
    >
    <InputSettingsStack className="es-orbital-group-composer-stack">
      <SelectionGroupHeader
        title={`${defaultTitle}（${groups.length}）`}
        actions={
          <SelectionAddButton
            label="添加分组"
            disabled={disabled}
            testId="orbital-group-add"
            onClick={addGroup}
          />
        }
      />

      {groups.length === 0 ? (
        <p className="es-orbital-group-empty">
          点击「添加分组」定义命名组（如 G1、G2），支持 3D 交互选原子、壳层多选与线性组合绘图。
        </p>
      ) : (
        <div className="es-orbital-group-list">
          {groups.map((group, index) => {
            const nameInvalid = !GROUP_NAME_RE.test(group.name.trim());
            const rowLabel = `分组 ${group.name || index + 1}`;
            const syncRangeTextToAtoms = (atomRangeText: string) => {
              if (!structure) {
                updateGroup(group.id, { atomRangeText });
                return;
              }
              const parsed = parseOrbitalAtomRangeIndices(atomRangeText, structure);
              const nextAtomIds = parsed
                .map((oneBased) => structure.atoms[oneBased - 1]?.id)
                .filter((atomId): atomId is string => Boolean(atomId));
              updateGroup(group.id, { atomRangeText, atomIds: nextAtomIds });
            };
            const confirmAtomIds = (atomIds: string[]) => {
              const uniqueIds = [...new Set(atomIds)];
              const indices = uniqueIds
                .map((atomId) => structure!.atoms.findIndex((a) => a.id === atomId) + 1)
                .filter((n) => n > 0);
              updateGroup(group.id, {
                atomIds: uniqueIds,
                atomRangeText: formatOrbitalAtomRangeIndices(indices),
              });
            };
            const atomPicker =
              structure && selectionPort ? (
                <AtomSelectionInput
                  structure={structure}
                  selectionPort={selectionPort}
                  label={rowLabel}
                  rowId={`orbital-group:${group.id}`}
                  atomIds={group.atomIds}
                  numberText={group.atomRangeText}
                  disabled={disabled}
                  placeholder="如 1-5,8 或 Cu"
                  onNumberTextChange={syncRangeTextToAtoms}
                  onClear={() => updateGroup(group.id, { atomIds: [], atomRangeText: '' })}
                  onConfirm={confirmAtomIds}
                />
              ) : structure && onRequestSelection ? (
                <AtomSelectionInput
                  structure={structure}
                  engine="gaussian"
                  purpose="fragment"
                  onRequestSelection={onRequestSelection}
                  label={rowLabel}
                  rowId={`orbital-group:${group.id}`}
                  atomIds={group.atomIds}
                  numberText={group.atomRangeText}
                  disabled={disabled}
                  placeholder="如 1-5,8 或 Cu"
                  onNumberTextChange={syncRangeTextToAtoms}
                  onClear={() => updateGroup(group.id, { atomIds: [], atomRangeText: '' })}
                  onConfirm={confirmAtomIds}
                />
              ) : (
                <InputSettingsField label="原子编号" controlWidth="text" className="es-orbital-group-atoms-fallback">
                  <input
                    aria-label={`${rowLabel}原子编号`}
                    type="text"
                    placeholder="如 1-5,8 或 Cu"
                    disabled={disabled}
                    value={group.atomRangeText}
                    onChange={(event) => syncRangeTextToAtoms(event.target.value)}
                  />
                </InputSettingsField>
              );

            const isExpanded = !isCompact || expandedGroupId === group.id;
            const displayName = group.name.trim() || `G${index + 1}`;
            const rawAtomSummary = group.atomRangeText.trim();
            const isDuplicateOfName =
              Boolean(rawAtomSummary) && rawAtomSummary.toLowerCase() === displayName.toLowerCase();
            const atomSummary = isDuplicateOfName
              ? group.atomIds.length > 0
                ? `${group.atomIds.length} 原子`
                : ''
              : rawAtomSummary
                ? rawAtomSummary
                : group.atomIds.length > 0
                  ? `${group.atomIds.length} 原子`
                  : '全部原子';
            const orbitalSummary = formatOrbitalSelectionSummary(group.orbitals);

            return (
              <div
                key={group.id}
                className={`es-orbital-group-row${isCompact ? ' is-compact' : ''}${isExpanded ? ' is-expanded' : ''}`}
                data-testid={`orbital-group-row-${group.name || index}`}
                data-expanded={isExpanded ? 'true' : 'false'}
              >
                {isCompact ? (
                  <>
                    <div className="es-orbital-group-summary-bar">
                      <label className="es-orbital-group-visible" title="在二维图中显示此分组曲线">
                        <input
                          type="checkbox"
                          aria-label={`绘制${rowLabel}`}
                          checked={group.visible}
                          disabled={disabled}
                          onChange={(event) => updateGroup(group.id, { visible: event.target.checked })}
                        />
                        {group.color && (
                          <span
                            className="es-orbital-group-swatch"
                            style={{ backgroundColor: group.color }}
                            aria-hidden="true"
                          />
                        )}
                      </label>
                      <button
                        type="button"
                        className="es-orbital-group-summary-trigger"
                        aria-expanded={isExpanded}
                        disabled={disabled}
                        onClick={() => setExpandedGroupId(isExpanded ? null : group.id)}
                      >
                        <strong className="es-orbital-group-summary-name">{displayName}</strong>
                        {atomSummary && <span className="es-orbital-group-summary-meta">{atomSummary}</span>}
                        <span className="es-orbital-group-summary-orb">{orbitalSummary}</span>
                      </button>
                      <button
                        type="button"
                        className="icon-button es-orbital-group-edit-btn"
                        aria-label={isExpanded ? `收起${rowLabel}` : `编辑${rowLabel}`}
                        title={isExpanded ? `收起${rowLabel}` : `编辑${rowLabel}`}
                        disabled={disabled}
                        onClick={() => setExpandedGroupId(isExpanded ? null : group.id)}
                      >
                        {isExpanded ? <ChevronUp size={13} aria-hidden="true" /> : <Pencil size={12} aria-hidden="true" />}
                      </button>
                      <SelectionRemoveButton
                        label={`删除${rowLabel}`}
                        disabled={disabled}
                        onClick={() => removeGroup(group.id)}
                      />
                    </div>
                    {isExpanded && (
                      <div className="es-orbital-group-editor">
                        <div className="es-orbital-group-row-main">
                          <InputSettingsField label="名称" controlWidth="short" className="es-orbital-group-name">
                            <input
                              aria-label={`${rowLabel}名称`}
                              type="text"
                              disabled={disabled}
                              aria-invalid={nameInvalid || undefined}
                              value={group.name}
                              onChange={(event) => updateGroup(group.id, { name: event.target.value })}
                            />
                          </InputSettingsField>
                          <InputSettingsField label="轨道" controlWidth="text" className="es-orbital-group-orbitals">
                            <OrbitalMultiSelectDropdown
                              value={group.orbitals}
                              disabled={disabled}
                              label={rowLabel}
                              allowSubshells={allowSubshells}
                              onChange={(orbitals) => updateGroup(group.id, { orbitals })}
                            />
                          </InputSettingsField>
                        </div>
                        <div className="es-orbital-group-row-atoms">{atomPicker}</div>
                        {renderGroupExtra && (
                          <div className="es-orbital-group-row-extra">{renderGroupExtra(group, index)}</div>
                        )}
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <div className="es-orbital-group-row-main">
                      <label className="es-orbital-group-visible" title="在二维图中显示此分组曲线">
                        <input
                          type="checkbox"
                          aria-label={`绘制${rowLabel}`}
                          checked={group.visible}
                          disabled={disabled}
                          onChange={(event) => updateGroup(group.id, { visible: event.target.checked })}
                        />
                        {group.color && (
                          <span
                            className="es-orbital-group-swatch"
                            style={{ backgroundColor: group.color }}
                            aria-hidden="true"
                          />
                        )}
                      </label>
                      <InputSettingsField label="名称" controlWidth="short" className="es-orbital-group-name">
                        <input
                          aria-label={`${rowLabel}名称`}
                          type="text"
                          disabled={disabled}
                          aria-invalid={nameInvalid || undefined}
                          value={group.name}
                          onChange={(event) => updateGroup(group.id, { name: event.target.value })}
                        />
                      </InputSettingsField>
                      <InputSettingsField label="轨道" controlWidth="text" className="es-orbital-group-orbitals">
                        <OrbitalMultiSelectDropdown
                          value={group.orbitals}
                          disabled={disabled}
                          label={rowLabel}
                          allowSubshells={allowSubshells}
                          onChange={(orbitals) => updateGroup(group.id, { orbitals })}
                        />
                      </InputSettingsField>
                      <SelectionRemoveButton
                        label={`删除${rowLabel}`}
                        disabled={disabled}
                        onClick={() => removeGroup(group.id)}
                      />
                    </div>
                    <div className="es-orbital-group-row-atoms">{atomPicker}</div>
                    {renderGroupExtra && (
                      <div className="es-orbital-group-row-extra">{renderGroupExtra(group, index)}</div>
                    )}
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}

      {allowCombinations && onCombinationsChange && (
        <div className="es-orbital-combo-section" data-testid="orbital-group-combinations">
          {isCompact && combinations.length === 0 && !extraFormulaControls ? (
            <div className="es-orbital-combo-compact-empty">
              <button
                type="button"
                className="button button-white selection-add-button"
                data-testid="orbital-combo-add"
                disabled={disabled || groupNames.length === 0}
                onClick={addCombination}
              >
                <Plus size={13} aria-hidden="true" />
                添加线性组合 (G1±G2)
              </button>
            </div>
          ) : (
            <div className="es-orbital-combo-header">
              <strong className="shared-input-card-title">线性组合公式（{combinations.length}）</strong>
              <button
                type="button"
                className="button button-white selection-add-button"
                data-testid="orbital-combo-add"
                disabled={disabled || groupNames.length === 0}
                onClick={addCombination}
              >
                <Plus size={14} aria-hidden="true" />
                添加组合
              </button>
            </div>
          )}
          {combinations.map((combo, index) => {
            const validation = evaluateOrbitalGroupFormula(combo.expression, groupNames);
            return (
              <div
                key={combo.id}
                className="pes-scan-formula-box es-orbital-combo-card"
                data-testid={`orbital-combo-row-${index}`}
              >
                <div className="es-orbital-combo-top">
                  <label className="es-orbital-group-visible" title="在二维图中显示此组合曲线">
                    <input
                      type="checkbox"
                      aria-label={`绘制组合${combo.label || index + 1}`}
                      checked={combo.visible}
                      disabled={disabled}
                      onChange={(event) => updateCombination(combo.id, { visible: event.target.checked })}
                    />
                  </label>
                  <InputSettingsField label="公式 =" controlWidth="full" className="pes-scan-q-field">
                    <input
                      ref={(node) => {
                        formulaInputRefs.current[combo.id] = node;
                      }}
                      aria-label={`组合${index + 1}表达式`}
                      placeholder="例如 G1 + G2 或 G1 - G2"
                      disabled={disabled}
                      aria-invalid={!validation.valid || undefined}
                      value={combo.expression}
                      onChange={(event) => updateCombination(combo.id, { expression: event.target.value })}
                    />
                  </InputSettingsField>
                  <button
                    type="button"
                    className="icon-button shared-coordinate-row-delete"
                    aria-label={`删除组合${index + 1}`}
                    title={`删除组合${index + 1}`}
                    disabled={disabled}
                    onClick={() => removeCombination(combo.id)}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
                <InputSettingsRow className="pes-scan-formula-strip">
                  <span className="pes-scan-tokens">
                    {groupNames.map((gName) => (
                      <button
                        key={gName}
                        type="button"
                        className="button pes-token-btn"
                        disabled={disabled}
                        onClick={() => insertToken(combo.id, gName)}
                      >
                        {gName}
                      </button>
                    ))}
                    {(['+', '−', '×', '÷'] as const).map((token) => (
                      <button
                        key={token}
                        type="button"
                        className="button pes-op-btn"
                        aria-label={`公式插入${token}`}
                        disabled={disabled}
                        onClick={() =>
                          insertToken(
                            combo.id,
                            token === '×' ? '*' : token === '÷' ? '/' : token === '−' ? ' - ' : ' + ',
                          )
                        }
                      >
                        {token}
                      </button>
                    ))}
                  </span>
                </InputSettingsRow>
                {!validation.valid && validation.error && (
                  <DismissibleNotice identity={validation.error}>{validation.error}</DismissibleNotice>
                )}
              </div>
            );
          })}
          {extraFormulaControls}
        </div>
      )}
    </InputSettingsStack>
    </div>
  );
}

export default OrbitalGroupComposer;
