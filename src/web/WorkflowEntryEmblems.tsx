import type { ReactNode } from 'react';
import {
  Axis3D,
  Box,
  Compass,
  Crop,
  FlipHorizontal2,
  Grid2x2,
  Grid3x3,
  Layers,
  ListOrdered,
  Maximize2,
  Move,
  Orbit,
  RotateCw,
  Scissors,
  Sparkles,
  Spline,
  Waypoints,
} from 'lucide-react';

export interface EntryVisualMeta {
  emblem: ReactNode;
  tone: 'crystal' | 'geometry' | 'fingertip' | 'xtb' | 'conformer' | 'pes' | 'grid';
}

export const WORKFLOW_ENTRY_META: Readonly<Record<string, EntryVisualMeta>> = {
  periodic: {
    tone: 'crystal',
    emblem: (
      <span className="opus-entry-emblem tone-crystal" aria-hidden="true">
        <svg viewBox="0 0 36 36" width="24" height="24" fill="none">
          <path d="M18 4L30 11V25L18 32L6 25V11L18 4Z" stroke="currentColor" strokeWidth="2.1" strokeLinejoin="round" />
          <path d="M18 4V18M18 18L30 11M18 18L6 11M18 18V32" stroke="currentColor" strokeWidth="1.6" strokeOpacity="0.65" />
          <circle cx="18" cy="18" r="2.7" fill="currentColor" />
          <circle cx="18" cy="4" r="2" fill="currentColor" />
          <circle cx="30" cy="25" r="2" fill="currentColor" />
          <circle cx="6" cy="25" r="2" fill="currentColor" />
        </svg>
      </span>
    ),
  },
  geometry: {
    tone: 'geometry',
    emblem: (
      <span className="opus-entry-emblem tone-geometry" aria-hidden="true">
        <svg viewBox="0 0 36 36" width="24" height="24" fill="none">
          <path d="M18 6V21M18 21L30 27M18 21L6 27" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M15 9L18 5L21 9" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M26 28.5L30.5 27L28.5 22.8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M9.8 28.5L5.5 27L7.5 22.8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M11 14A8.5 8.5 0 0 1 25 14" stroke="currentColor" strokeWidth="1.7" strokeDasharray="3 2.5" strokeLinecap="round" />
        </svg>
      </span>
    ),
  },
  xtb2: {
    tone: 'xtb',
    emblem: (
      <span className="opus-entry-emblem tone-xtb" aria-hidden="true">
        <svg viewBox="0 0 36 36" width="24" height="24" fill="none">
          <ellipse cx="18" cy="18" rx="13" ry="5.5" transform="rotate(-32 18 18)" stroke="currentColor" strokeWidth="1.9" />
          <ellipse cx="18" cy="18" rx="13" ry="5.5" transform="rotate(32 18 18)" stroke="currentColor" strokeWidth="1.9" strokeOpacity="0.72" />
          <circle cx="18" cy="18" r="3.4" fill="currentColor" />
        </svg>
      </span>
    ),
  },
  conformer: {
    tone: 'conformer',
    emblem: (
      <span className="opus-entry-emblem tone-conformer" aria-hidden="true">
        <svg viewBox="0 0 36 36" width="24" height="24" fill="none">
          <circle cx="11" cy="23" r="4" stroke="currentColor" strokeWidth="2" />
          <circle cx="25" cy="21" r="4" stroke="currentColor" strokeWidth="2" />
          <circle cx="18" cy="11" r="4.2" fill="currentColor" fillOpacity="0.22" stroke="currentColor" strokeWidth="2.1" />
          <path d="M14 19.5L16.2 14.8M22 18L19.8 14.8M15 22.5L21 21.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      </span>
    ),
  },
  path: {
    tone: 'pes',
    emblem: (
      <span className="opus-entry-emblem tone-pes" aria-hidden="true">
        <svg viewBox="0 0 36 36" width="24" height="24" fill="none">
          <path d="M4 27C9 27 12.5 10 18 10C23.5 10 26.5 23.5 32 23.5" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" />
          <circle cx="6.5" cy="26.5" r="2.5" fill="currentColor" />
          <circle cx="18" cy="10" r="3.1" fill="#ffffff" stroke="currentColor" strokeWidth="2.2" />
          <circle cx="29.8" cy="23.5" r="2.5" fill="currentColor" />
        </svg>
      </span>
    ),
  },
  fingertip: {
    tone: 'fingertip',
    emblem: (
      <span className="opus-entry-emblem tone-fingertip" aria-hidden="true">
        <svg viewBox="0 0 36 36" width="24" height="24" fill="none">
          <circle cx="10" cy="24" r="3.4" stroke="currentColor" strokeWidth="2" />
          <circle cx="23.5" cy="12.5" r="3.6" fill="currentColor" fillOpacity="0.2" stroke="currentColor" strokeWidth="2.1" />
          <path d="M12.6 21.6L20.8 14.8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          <path d="M23.5 5.5V8.3M30.5 12.5H27.7M28.5 7.5L26.4 9.6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          <path d="M18.5 25.5H29.5M26.5 22.5L29.5 25.5L26.5 28.5" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    ),
  },
  grid: {
    tone: 'grid',
    emblem: (
      <span className="opus-entry-emblem tone-grid" aria-hidden="true">
        <svg viewBox="0 0 36 36" width="24" height="24" fill="none">
          <rect x="6" y="6" width="24" height="24" rx="4.5" stroke="currentColor" strokeWidth="2" />
          <path d="M6 14H30M6 22H30M14 6V30M22 6V30" stroke="currentColor" strokeWidth="1.4" strokeOpacity="0.52" />
          <path d="M11.5 21.5C14 15.5 22 15.5 24.5 21.5" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
          <circle cx="18" cy="14" r="2.6" fill="currentColor" />
        </svg>
      </span>
    ),
  },
};

export function AdvancedModelingTaskIcon({ taskId }: { taskId: string }) {
  const size = 14;
  switch (taskId) {
    case 'cell-editor': return <Box size={size} aria-hidden="true" />;
    case 'supercell': return <Grid3x3 size={size} aria-hidden="true" />;
    case 'symmetry': return <Sparkles size={size} aria-hidden="true" />;
    case 'slab': return <Layers size={size} aria-hidden="true" />;
    case 'finite-cluster': return <Scissors size={size} aria-hidden="true" />;
    case 'axes': return <Axis3D size={size} aria-hidden="true" />;
    case 'translate': return <Move size={size} aria-hidden="true" />;
    case 'center': return <Compass size={size} aria-hidden="true" />;
    case 'rotate': return <RotateCw size={size} aria-hidden="true" />;
    case 'align': return <Waypoints size={size} aria-hidden="true" />;
    case 'principal-axes': return <Spline size={size} aria-hidden="true" />;
    case 'mirror': return <FlipHorizontal2 size={size} aria-hidden="true" />;
    case 'invert': return <Orbit size={size} aria-hidden="true" />;
    case 'scale': return <Maximize2 size={size} aria-hidden="true" />;
    case 'reorder': return <ListOrdered size={size} aria-hidden="true" />;
    case 'crop': return <Crop size={size} aria-hidden="true" />;
    default: return <Grid2x2 size={size} aria-hidden="true" />;
  }
}
