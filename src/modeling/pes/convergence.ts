export const FOUR_KEYS = ['maxForceHartreePerBohr','rmsForceHartreePerBohr','maxDisplacementBohr','rmsDisplacementBohr'] as const;
export const OPT_CONVERGENCE_PRESETS = {
  loose: {maxForceHartreePerBohr:.0015,rmsForceHartreePerBohr:.001,maxDisplacementBohr:.006,rmsDisplacementBohr:.004},
  medium: {maxForceHartreePerBohr:.00045,rmsForceHartreePerBohr:.0003,maxDisplacementBohr:.0018,rmsDisplacementBohr:.0012},
  tight: {maxForceHartreePerBohr:.0001,rmsForceHartreePerBohr:.00007,maxDisplacementBohr:.0006,rmsDisplacementBohr:.0004},
} as const;
