import {
  Activity,
  Cpu,
  Droplets,
  FileCode2,
  Grid3x3,
  HardDrive,
  Layers,
  SlidersHorizontal,
  Snowflake,
  Sparkles,
  Zap,
} from 'lucide-react';

/** Custom scientific emblems for Step 1 Software Chooser (Gaussian / ORCA). */
export function SoftwareEmblem({ engine }: { engine: 'gaussian' | 'orca' }) {
  if (engine === 'gaussian') {
    return (
      <span className="opus-software-emblem is-gaussian" aria-hidden="true">
        <svg viewBox="0 0 36 36" width="26" height="26" fill="none">
          <path
            d="M4.5 26.5c4.5 0 6.8-3.4 8.7-11.2 1.2-4.8 2.6-7.8 4.8-7.8s3.6 3 4.8 7.8c1.9 7.8 4.2 11.2 8.7 11.2"
            stroke="#ffffff"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M7 26.5h22"
            stroke="rgba(255,255,255,0.45)"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeDasharray="2 2.5"
          />
          <circle cx="18" cy="7.5" r="2.6" fill="rgba(255,255,255,0.88)" />
        </svg>
      </span>
    );
  }
  return (
    <span className="opus-software-emblem is-orca" aria-hidden="true">
      <svg viewBox="0 0 36 36" width="26" height="26" fill="none">
        <ellipse cx="18" cy="18" rx="12.5" ry="6.2" transform="rotate(-28 18 18)" stroke="rgba(255,255,255,0.85)" strokeWidth="1.9" />
        <ellipse cx="18" cy="18" rx="12.5" ry="6.2" transform="rotate(28 18 18)" stroke="rgba(165,243,252,0.85)" strokeWidth="1.9" />
        <circle cx="18" cy="18" r="3.4" fill="#ffffff" />
        <circle cx="27.2" cy="12.4" r="2" fill="#93c5fd" />
      </svg>
    </span>
  );
}

/** Semantic chemical icon badge for the 11 real ES input parameter cards. */
export function InputSectionIcon({ sectionKey }: { sectionKey?: string }) {
  if (!sectionKey) return null;

  switch (sectionKey) {
    case 'electronic-state':
      return (
        <span className="opus-sec-icon" aria-hidden="true">
          <Zap size={13} />
        </span>
      );
    case 'level':
      return (
        <span className="opus-sec-icon" aria-hidden="true">
          <Layers size={13} />
        </span>
      );
    case 'task-parameters':
      return (
        <span className="opus-sec-icon" aria-hidden="true">
          <SlidersHorizontal size={13} />
        </span>
      );
    case 'freeze':
      return (
        <span className="opus-sec-icon is-freeze" aria-hidden="true">
          <Snowflake size={13} />
        </span>
      );
    case 'solvent':
      return (
        <span className="opus-sec-icon" aria-hidden="true">
          <Droplets size={13} />
        </span>
      );
    case 'scf':
      return (
        <span className="opus-sec-icon" aria-hidden="true">
          <Activity size={13} />
        </span>
      );
    case 'integration':
      return (
        <span className="opus-sec-icon" aria-hidden="true">
          <Grid3x3 size={13} />
        </span>
      );
    case 'advanced':
      return (
        <span className="opus-sec-icon" aria-hidden="true">
          <Sparkles size={13} />
        </span>
      );
    case 'naming-resources':
      return (
        <span className="opus-sec-icon" aria-hidden="true">
          <Cpu size={13} />
        </span>
      );
    case 'source':
    case 'sources':
      return (
        <span className="opus-sec-icon" aria-hidden="true">
          <HardDrive size={13} />
        </span>
      );
    default:
      return (
        <span className="opus-sec-icon" aria-hidden="true">
          <FileCode2 size={13} />
        </span>
      );
  }
}
