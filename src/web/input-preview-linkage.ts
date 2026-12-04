import { useSyncExternalStore } from 'react';

export const INPUT_SECTION_LABELS: Readonly<Record<string, string>> = {
  jobname: '任务名',
  'electronic-state': '电荷与自旋多重度',
  level: '方法与基组',
  'reference-options': '参考态与初猜',
  'task-parameters': '核心参数',
  freeze: '冻结约束',
  solvent: '溶剂模型',
  scf: 'SCF 收敛帮助',
  integration: '积分与对称性',
  advanced: '高级选项',
  'naming-resources': '计算资源',
  source: 'CHK 与文件来源',
  sources: 'GBW / HESS 文件读取',
};

let activeInputSection: string | null = null;
const sectionListeners = new Set<() => void>();

export function setActiveInputSection(section: string | null) {
  if (section === activeInputSection) return;
  activeInputSection = section;
  sectionListeners.forEach((fn) => fn());
}

export function useActiveInputSection(): string | null {
  return useSyncExternalStore(
    (listener) => {
      sectionListeners.add(listener);
      return () => sectionListeners.delete(listener);
    },
    () => activeInputSection,
    () => null
  );
}

export function resolveInputSectionFromTarget(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  const secEl = target.closest<HTMLElement>('[data-input-section]');
  if (secEl) return secEl.getAttribute('data-input-section');
  if (target.closest('.input-task-name-row')) return 'jobname';
  return null;
}

export function focusLeftInputCard(section: string | null) {
  if (!section) return;
  setActiveInputSection(section);
  const host = document.querySelector<HTMLElement>('.workspace-input-panel:not([hidden])');
  if (!host) return;
  const target = section === 'jobname'
    ? host.querySelector<HTMLElement>('.input-task-name-row')
    : host.querySelector<HTMLElement>(`[data-input-section="${CSS.escape(section)}"]`);
  if (!target) return;
  target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  target.dataset.opusPulse = 'true';
  window.setTimeout(() => {
    delete target.dataset.opusPulse;
  }, 850);
}

/* --------------------------------------------------------------------------
 * Pure Line-Level Diff (ignores bulk coordinate shifts)
 * -------------------------------------------------------------------------- */
function isCoordinateLine(line: string): boolean {
  return /^\s*[A-Z][a-z]?(?:\([^)]*\))?(?:\s+-?1)?\s+-?\d+\.\d+\s+-?\d+\.\d+\s+-?\d+\.\d+/.test(line);
}

export function computeChangedLineIndices(prevLines: readonly string[], nextLines: readonly string[]): Set<number> {
  const changed = new Set<number>();
  if (!prevLines.length || !nextLines.length) return changed;
  const maxLen = Math.max(prevLines.length, nextLines.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i < nextLines.length && nextLines[i] !== prevLines[i]) {
      changed.add(i);
    }
  }
  if (changed.size > 10) {
    for (const idx of [...changed]) {
      if (isCoordinateLine(nextLines[idx] ?? '')) changed.delete(idx);
    }
  }
  return changed;
}

/**
 * Token-level diff for changed preview lines so only the actually modified or
 * newly added keyword spans trigger the readable refresh sweep animation.
 */
export function computeChangedTokens(
  prevLines: readonly string[],
  nextLines: readonly string[],
  engine: 'gaussian' | 'orca',
): Map<number, Set<number>> {
  const result = new Map<number, Set<number>>();
  const changedLines = computeChangedLineIndices(prevLines, nextLines);
  if (!changedLines.size) return result;

  // Map previous non-empty lines by prefix/type when lines shift vertically (e.g. inserting %nprocshared)
  const prevByText = new Set(prevLines.map((l) => l.trim()).filter(Boolean));
  const prevRouteLine =
    prevLines.find((l) => (engine === 'gaussian' ? /^\s*#[pnstPNST]?\s/.test(l) : /^\s*!/.test(l))) ?? '';

  for (const idx of changedLines) {
    const nextLine = nextLines[idx] ?? '';
    const nextTrim = nextLine.trim();
    if (!nextTrim) continue;
    const nextTokens = tokenizeInputLine(nextLine, engine);
    const isRoute = engine === 'gaussian' ? /^\s*#[pnstPNST]?\s/.test(nextLine) : /^\s*!/.test(nextLine);
    const oldLine = isRoute ? prevRouteLine : (prevLines[idx] ?? '');

    // If this exact line already existed elsewhere (just shifted down), skip false flash
    if (!isRoute && prevByText.has(nextTrim)) continue;

    if (!oldLine.trim() || (!isRoute && prevLines.length !== nextLines.length && !oldLine.trim())) {
      const allNonSpace = new Set<number>();
      nextTokens.forEach((tok, ti) => {
        if (tok.text.trim()) allNonSpace.add(ti);
      });
      if (allNonSpace.size) result.set(idx, allNonSpace);
      continue;
    }

    const oldTokenSet = new Set(
      tokenizeInputLine(oldLine, engine)
        .map((t) => t.text.trim())
        .filter(Boolean),
    );
    const diffSet = new Set<number>();
    nextTokens.forEach((tok, ti) => {
      const t = tok.text.trim();
      if (t && !oldTokenSet.has(t)) diffSet.add(ti);
    });
    // Fallback when token text was reordered or a single-token directive changed
    if (!diffSet.size) {
      nextTokens.forEach((tok, ti) => {
        if (tok.text.trim()) diffSet.add(ti);
      });
    }
    if (diffSet.size) result.set(idx, diffSet);
  }
  return result;
}

/* --------------------------------------------------------------------------
 * Real Gaussian 16 & ORCA 6.0 Card -> Preview Line Matcher
 * -------------------------------------------------------------------------- */
function findOrcaBlockIndices(lines: readonly string[], blockRegex: RegExp): number[] {
  const hits: number[] = [];
  let inBlock = false;
  let depth = 0;
  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (!inBlock && blockRegex.test(trimmed)) {
      inBlock = true;
      depth = 1;
      hits.push(idx);
      if (/\bend\b/i.test(trimmed)) {
        inBlock = false;
        depth = 0;
      }
      return;
    }
    if (inBlock) {
      hits.push(idx);
      if (/\b(?:Constraints|Scan)\b/i.test(trimmed) && !/\bend\b/i.test(trimmed)) depth += 1;
      const endMatches = trimmed.match(/\bend\b/gi);
      if (endMatches) {
        depth -= endMatches.length;
        if (depth <= 0) inBlock = false;
      }
    }
  });
  return hits;
}

export function matchInputLinesForSection(
  lines: readonly string[],
  engine: 'gaussian' | 'orca',
  section: string | null
): Set<number> {
  const matched = new Set<number>();
  if (!section || !lines.length) return matched;

  if (engine === 'gaussian') {
    const routeIdx = lines.findIndex((l) => /^\s*#[pnstPNST]?\s/.test(l));
    const stateIdx = lines.findIndex((l) => /^\s*-?\d+\s+\d+\s*$/.test(l));

    if (section === 'jobname') {
      lines.forEach((l, i) => {
        if (/^\s*%chk=/i.test(l)) matched.add(i);
      });
      if (stateIdx >= 2 && lines[stateIdx - 2]?.trim()) matched.add(stateIdx - 2);
    } else if (section === 'electronic-state') {
      if (stateIdx >= 0) matched.add(stateIdx);
    } else if (section === 'level' || section === 'reference-options') {
      if (routeIdx >= 0) matched.add(routeIdx);
      lines.forEach((l, i) => {
        if (i > stateIdx && (/^\s*\*{4}\s*$/.test(l) || /^\s*[A-Z][a-z]?(?:\s+[A-Z][a-z]?)*\s+0\s*$/.test(l))) {
          matched.add(i);
        }
      });
    } else if (section === 'task-parameters') {
      if (routeIdx >= 0) matched.add(routeIdx);
      lines.forEach((l, i) => {
        if (i > stateIdx && /^\s*[BADL]\s+\d+.*\bS\b/i.test(l)) matched.add(i);
      });
    } else if (section === 'freeze') {
      if (routeIdx >= 0 && /modredundant/i.test(lines[routeIdx] ?? '')) matched.add(routeIdx);
      lines.forEach((l, i) => {
        if (i > stateIdx && (/^\s*[BADL]\s+\d+.*\bF\b/i.test(l) || /^\s*[A-Z][a-z]?\s+-1\s+/.test(l) || /冻结/.test(l))) {
          matched.add(i);
        }
      });
    } else if (section === 'solvent') {
      if (routeIdx >= 0 && /scrf/i.test(lines[routeIdx] ?? '')) matched.add(routeIdx);
    } else if (section === 'scf') {
      if (routeIdx >= 0 && /\bscf(?:=|\b)/i.test(lines[routeIdx] ?? '')) matched.add(routeIdx);
    } else if (section === 'integration') {
      if (routeIdx >= 0 && /\b(?:int=|nosymm|symmetry=)/i.test(lines[routeIdx] ?? '')) matched.add(routeIdx);
    } else if (section === 'advanced') {
      if (routeIdx >= 0 && /\b(?:iop\(|temperature=|pressure=|pop=|density=|output=|volume)/i.test(lines[routeIdx] ?? '')) {
        matched.add(routeIdx);
      }
    } else if (section === 'naming-resources') {
      lines.forEach((l, i) => {
        if (/^\s*%(?:nprocshared|mem)=/i.test(l)) matched.add(i);
      });
    } else if (section === 'source') {
      lines.forEach((l, i) => {
        if (/^\s*%(?:oldchk|chk)=/i.test(l)) matched.add(i);
      });
      if (routeIdx >= 0 && /(?:guess=|geom=)/i.test(lines[routeIdx] ?? '')) matched.add(routeIdx);
    }
  } else {
    // ORCA 6.0
    const bangIdx = lines.findIndex((l) => /^\s*!/.test(l));
    const xyzIdx = lines.findIndex((l) => /^\s*\*\s*xyz(?:file)?\s+/i.test(l));

    if (section === 'jobname') {
      lines.forEach((l, i) => {
        if (/^\s*%base\b/i.test(l) || (i === 0 && /^\s*#/.test(l))) matched.add(i);
      });
    } else if (section === 'electronic-state') {
      if (xyzIdx >= 0) matched.add(xyzIdx);
      const endStar = lines.findIndex((l, i) => i > xyzIdx && /^\s*\*\s*$/.test(l));
      if (endStar >= 0) matched.add(endStar);
    } else if (section === 'level' || section === 'reference-options') {
      if (bangIdx >= 0) matched.add(bangIdx);
      findOrcaBlockIndices(lines, /^%basis\b/i).forEach((i) => matched.add(i));
    } else if (section === 'task-parameters') {
      if (bangIdx >= 0) matched.add(bangIdx);
      findOrcaBlockIndices(lines, /^%(?:freq|tddft|irc|neb|eprnmr|md)\b/i).forEach((i) => matched.add(i));
    } else if (section === 'freeze') {
      findOrcaBlockIndices(lines, /^%geom\b/i).forEach((i) => matched.add(i));
    } else if (section === 'solvent') {
      if (bangIdx >= 0 && /cpcm/i.test(lines[bangIdx] ?? '')) matched.add(bangIdx);
      findOrcaBlockIndices(lines, /^%cpcm\b/i).forEach((i) => matched.add(i));
    } else if (section === 'scf') {
      if (bangIdx >= 0 && /\b(?:tightscf|verytightscf|normalscf|slowconv|veryslowconv|kdiis|soscf|nososcf|notrah)\b/i.test(lines[bangIdx] ?? '')) {
        matched.add(bangIdx);
      }
      findOrcaBlockIndices(lines, /^%scf\b/i).forEach((i) => matched.add(i));
    } else if (section === 'integration') {
      if (bangIdx >= 0 && /\b(?:defgrid\d?|nofinalgrid|usesym|nosym)\b/i.test(lines[bangIdx] ?? '')) matched.add(bangIdx);
    } else if (section === 'advanced') {
      if (bangIdx >= 0) matched.add(bangIdx);
    } else if (section === 'naming-resources') {
      lines.forEach((l, i) => {
        if (/^\s*%(?:pal|maxcore)\b/i.test(l)) matched.add(i);
      });
    } else if (section === 'source' || section === 'sources') {
      lines.forEach((l, i) => {
        if (/^\s*%(?:moinp|base)\b/i.test(l)) matched.add(i);
      });
      if (bangIdx >= 0 && /moread/i.test(lines[bangIdx] ?? '')) matched.add(bangIdx);
    }
  }

  return matched;
}

export interface SectionGhostHint {
  /** Insert visual ghost hint immediately after this 0-based line index (-1 = before line 0). */
  insertAfterIndex: number;
  label: string;
  note: string;
}

export function getSectionGhostHint(
  lines: readonly string[],
  engine: 'gaussian' | 'orca',
  section: string | null
): SectionGhostHint | null {
  if (!section || !lines.length) return null;
  const routeIdx = engine === 'gaussian'
    ? lines.findIndex((l) => /^\s*#[pnstPNST]?\s/.test(l))
    : lines.findIndex((l) => /^\s*!/.test(l));
  const safeRoute = routeIdx >= 0 ? routeIdx : 0;

  if (section === 'naming-resources') {
    return {
      insertAfterIndex: -1,
      label: '计算资源 · 当前不预设',
      note: engine === 'gaussian'
        ? '指定核数 / 内存后将在此处写入 %nprocshared / %mem'
        : '指定核数 / 内存后将在此处写入 %pal / %maxcore',
    };
  }
  if (section === 'solvent') {
    return {
      insertAfterIndex: safeRoute,
      label: '溶剂模型 · 当前气相',
      note: engine === 'gaussian'
        ? '启用后将在路线行写入 scrf=(smd/pcm, solvent=...)'
        : '启用后将在此处写入 CPCM / %cpcm 溶剂块',
    };
  }
  if (section === 'freeze') {
    return {
      insertAfterIndex: lines.length - 1,
      label: '冻结约束 · 当前未启用',
      note: engine === 'gaussian'
        ? '启用冻结后将在坐标后写入 ModRedundant 冻结行'
        : '启用冻结后将写入 %geom Constraints 块',
    };
  }
  if (section === 'scf') {
    return {
      insertAfterIndex: safeRoute,
      label: 'SCF 收敛帮助 · 当前默认',
      note: engine === 'gaussian'
        ? '启用后将在路线行写入 scf=(...) 收敛关键词'
        : '启用后将写入 %scf 收敛控制块',
    };
  }
  if (section === 'integration') {
    return {
      insertAfterIndex: safeRoute,
      label: '积分与对称性 · 当前默认',
      note: engine === 'gaussian'
        ? '启用后将在路线行写入 int=(...) / nosymm'
        : '启用后将在关键词行写入 DefGrid / 积分选项',
    };
  }
  if (section === 'source' || section === 'sources') {
    return {
      insertAfterIndex: -1,
      label: engine === 'gaussian' ? 'CHK 与文件来源 · 当前未写入' : 'GBW / HESS 读取 · 当前未写入',
      note: engine === 'gaussian'
        ? '勾选保存或读取 CHK 后将在此处写入 %chk / %oldchk / guess / geom'
        : '启用读取初猜轨道后将在此处写入 %moinp / MORead',
    };
  }
  return null;
}

export interface SectionGhostPreview {
  /** 'inline-route' appends faint syntax directly onto route line; 'ghost-lines' inserts faint syntax lines at exact target position. */
  mode: 'inline-route' | 'ghost-lines';
  lineIndex?: number;
  insertAfterIndex?: number;
  ghostText?: string;
  ghostLines?: string[];
}

export function getSectionGhostPreview(
  lines: readonly string[],
  engine: 'gaussian' | 'orca',
  section: string | null,
): SectionGhostPreview | null {
  if (!section || !lines.length) return null;
  const routeIdx =
    engine === 'gaussian'
      ? lines.findIndex((l) => /^\s*#[pnstPNST]?\s/.test(l))
      : lines.findIndex((l) => /^\s*!/.test(l));
  const safeRoute = routeIdx >= 0 ? routeIdx : 0;

  if (section === 'solvent') {
    return engine === 'gaussian'
      ? { mode: 'inline-route', lineIndex: safeRoute, ghostText: 'scrf=(smd,solvent=water)' }
      : { mode: 'inline-route', lineIndex: safeRoute, ghostText: 'CPCM(Water)' };
  }
  if (section === 'scf') {
    return engine === 'gaussian'
      ? { mode: 'inline-route', lineIndex: safeRoute, ghostText: 'scf=(maxcycle=256,xqc)' }
      : { mode: 'ghost-lines', insertAfterIndex: safeRoute, ghostLines: ['%scf', '  MaxIter 256', 'end'] };
  }
  if (section === 'integration') {
    return engine === 'gaussian'
      ? { mode: 'inline-route', lineIndex: safeRoute, ghostText: 'int=ultrafine nosymm' }
      : { mode: 'inline-route', lineIndex: safeRoute, ghostText: 'DefGrid3' };
  }
  if (section === 'naming-resources') {
    return engine === 'gaussian'
      ? { mode: 'ghost-lines', insertAfterIndex: -1, ghostLines: ['%nprocshared=8', '%mem=16GB'] }
      : { mode: 'ghost-lines', insertAfterIndex: -1, ghostLines: ['%pal nprocs 8 end', '%maxcore 2000'] };
  }
  if (section === 'freeze') {
    return engine === 'gaussian'
      ? { mode: 'ghost-lines', insertAfterIndex: lines.length - 1, ghostLines: ['B 1 2 F'] }
      : { mode: 'ghost-lines', insertAfterIndex: safeRoute, ghostLines: ['%geom', '  Constraints { C 0 C } end', 'end'] };
  }
  if (section === 'source' || section === 'sources') {
    return engine === 'gaussian'
      ? { mode: 'ghost-lines', insertAfterIndex: -1, ghostLines: ['%chk=job.chk'] }
      : { mode: 'ghost-lines', insertAfterIndex: safeRoute, ghostLines: ['%moinp "prev.gbw"'] };
  }
  if (section === 'reference-options') {
    return engine === 'gaussian'
      ? { mode: 'inline-route', lineIndex: safeRoute, ghostText: 'guess=mix' }
      : { mode: 'inline-route', lineIndex: safeRoute, ghostText: 'UKS' };
  }
  return null;
}

export function inferSectionFromToken(
  line: string,
  tokenText: string,
  engine: 'gaussian' | 'orca',
): string | null {
  const t = tokenText.trim();
  if (!t) return null;
  const isRoute = engine === 'gaussian' ? /^\s*#[pnstPNST]?\s/.test(line) : /^\s*!/.test(line);
  if (!isRoute) return inferSectionFromLine(line, engine);

  if (/^(?:#[pnst]?|!)$/i.test(t)) return 'level';
  if (/^(?:scrf=.*|cpcm(?:\(.*\))?|smd)$/i.test(t)) return 'solvent';
  if (/^(?:scf=.*|tightscf|verytightscf|normalscf|strongscf|sloppyscf|loosescf|slowconv|veryslowconv|kdiis|soscf|nososcf|notrah)$/i.test(t)) return 'scf';
  if (/^(?:int=.*|nosymm|symmetry=.*|defgrid\d?|nofinalgrid|usesym|nosym)$/i.test(t)) return 'integration';
  if (/^(?:guess=.*|geom=.*|moread|noautostart)$/i.test(t)) return engine === 'orca' ? 'sources' : 'source';
  if (/^(?:opt(?:=.*)?|freq(?:=.*)?|irc(?:=.*)?|td(?:=.*)?|nmr(?:=.*)?|optts|scan|sp|numfreq|anfreq|neb.*|temperature=.*|pressure=.*)$/i.test(t)) {
    return /modredundant/i.test(t) ? 'freeze' : 'task-parameters';
  }
  if (/^(?:uks|rks|roks|uhf|rhf|stable=.*)$/i.test(t)) return 'reference-options';
  if (/^(?:iop\(.*|pop=.*|density=.*|output=.*|volume|miniprint|smallprint|normalprint|largeprint|printbasis|printmos)$/i.test(t)) return 'advanced';
  return 'level';
}

export function tokenBelongsToSection(
  line: string,
  tokenText: string,
  engine: 'gaussian' | 'orca',
  section: string | null,
): boolean {
  if (!section || !tokenText.trim()) return false;
  const isRoute = engine === 'gaussian' ? /^\s*#[pnstPNST]?\s/.test(line) : /^\s*!/.test(line);
  if (!isRoute) return false;
  const owner = inferSectionFromToken(line, tokenText, engine);
  if (owner === section) return true;
  // On Gaussian route lines, `opt=(modredundant,...)` also belongs to freeze when hovering freeze
  if (section === 'freeze' && /modredundant/i.test(tokenText)) return true;
  if (section === 'level' && owner === 'reference-options') return true;
  return false;
}

export function inferSectionFromLine(line: string, engine: 'gaussian' | 'orca'): string | null {
  const t = line.trim();
  if (!t) return null;
  if (engine === 'gaussian') {
    if (/^%(?:nprocshared|mem)=/i.test(t)) return 'naming-resources';
    if (/^%(?:chk|oldchk)=/i.test(t)) return 'source';
    if (/^#[pnst]?/i.test(t)) return 'level';
    if (/^-?\d+\s+\d+$/.test(t)) return 'electronic-state';
    if (/^[BADL]\s+\d+.*\bF\b/i.test(t) || /^[A-Z][a-z]?\s+-1\s+/.test(t)) return 'freeze';
  } else {
    if (/^%(?:pal|maxcore)\b/i.test(t)) return 'naming-resources';
    if (/^%cpcm\b|smd\s+true|smdsolvent/i.test(t)) return 'solvent';
    if (/^%geom\b|\{\s*[CBAD]\s+\d+/i.test(t)) return 'freeze';
    if (/^%(?:freq|tddft|irc|neb)\b/i.test(t)) return 'task-parameters';
    if (/^%scf\b/i.test(t)) return 'scf';
    if (/^\*\s*xyz/i.test(t)) return 'electronic-state';
    if (/^!/.test(t)) return 'level';
  }
  return null;
}

/* --------------------------------------------------------------------------
 * Single-Pass Safe Syntax Tokenizer (Pure React spans, zero HTML injection)
 * -------------------------------------------------------------------------- */
export interface SyntaxToken {
  text: string;
  kind: 'dir' | 'kw' | 'opt' | 'com' | 'frz' | 'num' | 'plain';
}

export function tokenizeInputLine(line: string, engine: 'gaussian' | 'orca'): SyntaxToken[] {
  if (!line) return [{ text: ' ', kind: 'plain' }];
  const trimmed = line.trim();
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) return [{ text: line, kind: 'com' }];
  if (engine === 'orca' && trimmed.startsWith('#')) return [{ text: line, kind: 'com' }];
  if (/^\s*%/.test(line) || /^\s*end(?:\s+end)?\s*$/i.test(line)) return [{ text: line, kind: 'dir' }];
  if (/^\s*-?\d+\s+\d+\s*$/.test(line) || /^\s*\*\s*xyz/i.test(line) || /^\s*\*\s*$/.test(line)) {
    return [{ text: line, kind: 'dir' }];
  }
  if (/^\s*[BADL]\s+\d+.*\bF\b/i.test(line) || /^\s*\{\s*[CBAD]\s+\d+.*C\s*\}\s*$/i.test(line)) {
    return [{ text: line, kind: 'frz' }];
  }
  if ((engine === 'gaussian' && /^\s*#[pnstPNST]?\s/.test(line)) || (engine === 'orca' && /^\s*!/.test(line))) {
    return line.split(/(\s+)/).map((part) => {
      if (!part || /^\s+$/.test(part)) return { text: part, kind: 'plain' as const };
      if (/^(?:#[pnst]?|!)$/i.test(part)) return { text: part, kind: 'dir' as const };
      if (/^(?:opt(?:=.*)?|freq(?:=.*)?|irc(?:=.*)?|td(?:=.*)?|nmr(?:=.*)?|optts|scan|sp)$/i.test(part)) {
        return { text: part, kind: 'kw' as const };
      }
      if (/^(?:scrf=.*|cpcm\(.*\)|em=.*|d3bj|d4|int=.*|scf=.*|nosymm|tightscf|defgrid\d?|rijcosx|def2\/j|uks|moread|guess=.*|geom=.*|5d|noautostart|temperature=.*|pressure=.*)$/i.test(part)) {
        return { text: part, kind: 'opt' as const };
      }
      return { text: part, kind: 'num' as const };
    });
  }
  if (isCoordinateLine(line)) {
    if (/\s-1\s/.test(line)) return [{ text: line, kind: 'frz' }];
    return [{ text: line, kind: 'num' }];
  }
  return [{ text: line, kind: 'plain' }];
}
