/* Bespoke duotone chemical emblems for Fragment Library categories and
 * compact semantic colored micro-icons for 3D modeling rail buttons. */

export function FragmentCategoryEmblem({ category }: { category: 'functional' | 'ring' | 'chain' | 'copied' }) {

  if (category === 'functional') {
    return (
      <span className="opus-frag-emblem opus-frag-emblem-functional" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none">
          <path d="M3.5 14.5 9.5 11.2" stroke="var(--frag-stem, currentColor)" strokeWidth="1.9" strokeLinecap="round" />
          <path d="M10.4 10.2V4.8M12.6 10.2V4.8" stroke="var(--frag-c2, #d9584a)" strokeWidth="1.7" strokeLinecap="round" />
          <path d="M13 11.8 18.2 14.8" stroke="var(--frag-c1, var(--opus-accent, #1f8f6b))" strokeWidth="1.9" strokeLinecap="round" />
          <circle cx="11.5" cy="11.4" r="3" fill="var(--frag-fill, var(--opus-accent-soft, rgba(31, 143, 107, 0.16)))" stroke="var(--frag-c1, var(--opus-accent, #1f8f6b))" strokeWidth="1.6" />
          <circle cx="11.5" cy="4.2" r="2.3" fill="var(--frag-c2, #d9584a)" />
          <circle cx="19.3" cy="15.4" r="2.4" fill="var(--frag-c1, var(--opus-accent, #1f8f6b))" />
          <circle cx="3.2" cy="14.7" r="1.6" fill="var(--frag-stem, currentColor)" fillOpacity=".7" />
        </svg>
      </span>
    );
  }
  if (category === 'ring') {
    return (
      <span className="opus-frag-emblem opus-frag-emblem-ring" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none">
          <polygon
            points="12,3 19.6,7.4 19.6,16.6 12,21 4.4,16.6 4.4,7.4"
            fill="var(--frag-fill, var(--opus-accent-soft, rgba(31, 143, 107, 0.14)))"
            stroke="var(--frag-c1, var(--opus-accent, #1f8f6b))"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          <circle cx="12" cy="12" r="4.1" stroke="var(--frag-c2, var(--opus-b, var(--opus-accent, #1f8f6b)))" strokeWidth="1.55" strokeDasharray="3.2 1.8" />
          <circle cx="12" cy="3" r="1.45" fill="var(--frag-c1, var(--opus-accent, #1f8f6b))" />
          <circle cx="19.6" cy="7.4" r="1.45" fill="var(--frag-c2, var(--opus-b, var(--opus-accent, #1f8f6b)))" />
          <circle cx="19.6" cy="16.6" r="1.45" fill="var(--frag-c1, var(--opus-accent, #1f8f6b))" />
          <circle cx="12" cy="21" r="1.45" fill="var(--frag-c2, var(--opus-b, var(--opus-accent, #1f8f6b)))" />
          <circle cx="4.4" cy="16.6" r="1.45" fill="var(--frag-c1, var(--opus-accent, #1f8f6b))" />
          <circle cx="4.4" cy="7.4" r="1.45" fill="var(--frag-c2, var(--opus-b, var(--opus-accent, #1f8f6b)))" />
        </svg>
      </span>
    );
  }
  if (category === 'chain') {
    return (
      <span className="opus-frag-emblem opus-frag-emblem-chain" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none">
          <polyline
            points="3.2,15.5 7.8,8.5 12.2,15.5 16.6,8.5 20.8,15.5"
            stroke="var(--frag-c1, var(--opus-accent, #1f8f6b))"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="3.2" cy="15.5" r="2" fill="var(--frag-c1, var(--opus-accent, #1f8f6b))" />
          <circle cx="7.8" cy="8.5" r="2" fill="var(--frag-c2, #d38b28)" />
          <circle cx="12.2" cy="15.5" r="2" fill="var(--frag-c1, var(--opus-accent, #1f8f6b))" />
          <circle cx="16.6" cy="8.5" r="2" fill="var(--frag-c2, #d38b28)" />
          <circle cx="20.8" cy="15.5" r="2" fill="var(--frag-c1, var(--opus-accent, #1f8f6b))" />
        </svg>
      </span>
    );
  }
  return (
    <span className="opus-frag-emblem opus-frag-emblem-copied" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="17" height="17" fill="none">
        <rect x="3.5" y="6.5" width="14" height="13.5" rx="2.8" fill="var(--frag-fill, var(--opus-accent-soft, rgba(112, 98, 196, 0.15)))" stroke="var(--frag-c1, var(--opus-accent, #6658b8))" strokeWidth="1.6" />
        <path d="M7.5 6.5V5.2A2.2 2.2 0 0 1 9.7 3h8.1A2.2 2.2 0 0 1 20 5.2v9.6a2.2 2.2 0 0 1-2.2 2.2h-.3" stroke="var(--frag-c1, var(--opus-accent, #8578cf))" strokeWidth="1.5" strokeLinecap="round" strokeOpacity=".82" />
        <path d="M7.6 15.2 10.5 11.4 13.8 14.2" stroke="var(--frag-c1, var(--opus-accent, #5b4db0))" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="7.6" cy="15.2" r="1.4" fill="var(--frag-c2, var(--opus-b, var(--opus-accent, #6658b8)))" />
        <circle cx="10.5" cy="11.4" r="1.55" fill="var(--frag-c1, var(--opus-accent, #6658b8))" />
        <circle cx="13.8" cy="14.2" r="1.4" fill="var(--frag-c3, #d86f5c)" />
      </svg>
    </span>
  );
}

export type ModelingActionIconName =
  | 'measure.auto'
  | 'measure.distance'
  | 'measure.angle'
  | 'measure.dihedral'
  | 'select.box'
  | 'select.point'
  | 'select.bond'
  | 'select.clear'
  | 'edit.add-h'
  | 'edit.delete'
  | 'bond.perceive'
  | 'bond.show'
  | 'bond.hide';

export function ModelingActionIcon({ name }: { name: ModelingActionIconName }) {
  switch (name) {
    case 'measure.auto':
      return (
        <span className="opus-btn-avatar opus-av-teal" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
            <path d="M2.5 11.5 11.5 2.5l2 2-9 9-2-2Z" fill="currentColor" fillOpacity=".18" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
            <path d="M6.8 7.2 8 8.4M9.1 4.9l1.2 1.2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
            <path d="M12.5 9.8v2.7M11.15 11.15h2.7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </svg>
        </span>
      );
    case 'measure.distance':
      return (
        <span className="opus-btn-avatar opus-av-sky" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
            <path d="M4.6 11.4 11.4 4.6" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeDasharray="2 1.8" />
            <circle cx="3.6" cy="12.4" r="2.1" fill="currentColor" fillOpacity=".24" stroke="currentColor" strokeWidth="1.35" />
            <circle cx="12.4" cy="3.6" r="2.1" fill="currentColor" fillOpacity=".24" stroke="currentColor" strokeWidth="1.35" />
          </svg>
        </span>
      );
    case 'measure.angle':
      return (
        <span className="opus-btn-avatar opus-av-cyan" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
            <path d="M12.8 12.2H3.6L11.2 3.8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M7.6 12.2a4.2 4.2 0 0 0-1.4-3.1" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
            <circle cx="3.6" cy="12.2" r="1.45" fill="currentColor" />
            <circle cx="11.2" cy="3.8" r="1.35" fill="currentColor" />
            <circle cx="12.8" cy="12.2" r="1.35" fill="currentColor" />
          </svg>
        </span>
      );
    case 'measure.dihedral':
      return (
        <span className="opus-btn-avatar opus-av-indigo" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
            <path d="M2.6 11.5 5.4 5.2 10.6 10.8 13.4 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M6.6 3.7c1.6-.6 3.2-.2 4 1" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeDasharray="1.8 1.5" />
            <circle cx="2.6" cy="11.5" r="1.35" fill="currentColor" />
            <circle cx="5.4" cy="5.2" r="1.45" fill="currentColor" fillOpacity=".28" stroke="currentColor" strokeWidth="1.2" />
            <circle cx="10.6" cy="10.8" r="1.45" fill="currentColor" fillOpacity=".28" stroke="currentColor" strokeWidth="1.2" />
            <circle cx="13.4" cy="4.5" r="1.35" fill="currentColor" />
          </svg>
        </span>
      );
    case 'select.box':
      return (
        <span className="opus-btn-avatar opus-av-amber" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
            <rect x="2.6" y="2.6" width="10.8" height="10.8" rx="2.2" fill="currentColor" fillOpacity=".15" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2.8 2" />
            <circle cx="8" cy="8" r="1.7" fill="currentColor" />
          </svg>
        </span>
      );
    case 'select.point':
      return (
        <span className="opus-btn-avatar opus-av-amber" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
            <path d="M3.5 2.6v9.8l2.7-2.6 1.8 3.6 1.7-.8-1.8-3.6 3.6-.3-8-6.1Z" fill="currentColor" fillOpacity=".22" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
          </svg>
        </span>
      );
    case 'select.bond':
      return (
        <span className="opus-btn-avatar opus-av-gold" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
            <path d="M4.7 11.3 11.3 4.7" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeOpacity=".32" />
            <path d="M4.7 11.3 11.3 4.7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            <circle cx="3.8" cy="12.2" r="1.9" fill="currentColor" />
            <circle cx="12.2" cy="3.8" r="1.9" fill="currentColor" />
          </svg>
        </span>
      );
    case 'select.clear':
      return (
        <span className="opus-btn-avatar opus-av-slate" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
            <rect x="2.6" y="2.6" width="10.8" height="10.8" rx="2.2" stroke="currentColor" strokeWidth="1.3" strokeDasharray="2.5 2" strokeOpacity=".75" />
            <path d="M5.6 5.6 10.4 10.4M10.4 5.6 5.6 10.4" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
          </svg>
        </span>
      );
    case 'edit.add-h':
      return (
        <span className="opus-btn-avatar opus-av-emerald" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
            <circle cx="9.6" cy="8.6" r="4.3" fill="currentColor" fillOpacity=".18" stroke="currentColor" strokeWidth="1.35" />
            <path d="M8.1 6.8v3.6M11.1 6.8v3.6M8.1 8.6h3" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
            <path d="M3.5 3.2v3.2M1.9 4.8h3.2" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
          </svg>
        </span>
      );
    case 'edit.delete':
      return (
        <span className="opus-btn-avatar opus-av-coral" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
            <path d="M3.4 4.8h9.2M6.2 4.8V3.5c0-.5.4-.9.9-.9h1.8c.5 0 .9.4.9.9v1.3" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
            <path d="M4.6 4.8l.6 7.7c.1.6.5 1.1 1.2 1.1h3.2c.7 0 1.1-.5 1.2-1.1l.6-7.7" fill="currentColor" fillOpacity=".15" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
            <path d="M6.9 7.3v3.8M9.1 7.3v3.8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
          </svg>
        </span>
      );
    case 'bond.perceive':
      return (
        <span className="opus-btn-avatar opus-av-violet" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
            <path d="M4.2 11.4 9.8 5.8M5.8 12.6l5.6-5.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            <circle cx="4.2" cy="11.8" r="1.7" fill="currentColor" fillOpacity=".24" stroke="currentColor" strokeWidth="1.25" />
            <circle cx="10.8" cy="5.8" r="1.7" fill="currentColor" fillOpacity=".24" stroke="currentColor" strokeWidth="1.25" />
            <path d="M12.5 1.6v2.6M11.2 2.9h2.6" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
          </svg>
        </span>
      );
    case 'bond.show':
      return (
        <span className="opus-btn-avatar opus-av-teal" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
            <path d="M4.4 11.6 11.6 4.4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
            <circle cx="3.8" cy="12.2" r="2" fill="currentColor" fillOpacity=".24" stroke="currentColor" strokeWidth="1.35" />
            <circle cx="12.2" cy="3.8" r="2" fill="currentColor" fillOpacity=".24" stroke="currentColor" strokeWidth="1.35" />
          </svg>
        </span>
      );
    case 'bond.hide':
      return (
        <span className="opus-btn-avatar opus-av-slate" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
            <path d="M4.6 11.4 11.4 4.6" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeDasharray="2 2.2" strokeOpacity=".6" />
            <circle cx="3.8" cy="12.2" r="1.9" fill="currentColor" fillOpacity=".18" stroke="currentColor" strokeWidth="1.3" />
            <circle cx="12.2" cy="3.8" r="1.9" fill="currentColor" fillOpacity=".18" stroke="currentColor" strokeWidth="1.3" />
            <path d="M3 3l10 10" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
          </svg>
        </span>
      );
  }
}
