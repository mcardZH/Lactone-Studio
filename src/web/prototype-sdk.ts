/**
 * Ester Studio · Live Prototype SDK Barrel (DEV / Prototype Runner Only)
 * Re-exports authentic production ES components and read-only 3Dmol rendering
 * so incremental extensions in `agy/<role>/prototypes/` never rebuild fake shells.
 * Never imported by `src/main.tsx` or production `dist/`.
 */
export {
  registerEsLivePrototype,
  notifyEsPrototypeUpdate,
  isEsLivePrototypeEnabled,
  type EsLivePrototypeExtension,
  type EsPrototypeContext,
  type EsPrototypeDocumentSummary,
  type EsPrototypeRailItem,
  type EsNativeModuleId,
} from './prototype-extension';

export {
  InputSettingsCard,
  InputSettingsField,
  InputSettingsRow,
  InputSettingsStack,
} from './InputSettingsFields';

export {
  InputSettingsLayout,
  InputSettingsSection,
  InputSettingsAction,
  InputSettingsEnableCard,
  InputSettingsCheckbox,
  InputTaskChoice,
} from './InputSettingsLayout';

export { default as NumericInput } from './NumericInput';
export { default as OpusInfoBadge } from './OpusInfoBadge';
export { DismissibleNotice } from './DismissibleNotice';
export { default as DialogShell } from './DialogShell';
export { WorkflowSessionBar, WorkflowContentCard } from './WorkflowPresentation';
export { default as WorkspaceDayNightToggle } from './WorkspaceDayNightToggle';
export { WorkspaceColumns, WorkspaceColumnDivider, useWorkspaceColumns } from './modeling/WorkspaceColumns';
export { default as WorkspaceTab, WorkspaceTabCloseIcon } from './modeling/WorkspaceTab';
export { default as ModelViewToolbar } from './modeling/ModelViewToolbar';
export { default as CanvasClearToolbar } from './modeling/CanvasClearToolbar';
export { default as CompactModelLegend } from './modeling/CompactModelLegend';
export { default as PhysicalAxesOverlay } from './modeling/PhysicalAxesOverlay';
export { default as Fragment3DPreview } from './modeling/Fragment3DPreview';
export { default as SurfaceAppearance3DPreview } from './results/SurfaceAppearance3DPreview';
export { AnalysisCardDeck, ANALYSIS_ENTRIES } from './results/PostprocessDisplayPanel';

// Read-only 3D rendering public entrypoints (render/ shader internals remain frozen)
export { createRenderAdapter, type RenderAdapter } from './modeling/render/adapter';
export { elementColor, presentElementColors } from './modeling/render/element-colors';
export { DEFAULT_DISPLAY, type DisplaySettings } from '../modeling/contracts';

// Live theme, font, motion & compute-busy hooks
export {
  OPUS_VISUAL_EDITIONS,
  useOpusVisualEdition,
  setOpusVisualEdition,
  useOpusComputeBusy,
  acquireOpusComputeBusy,
} from './opus-review-edition';
export {
  readInterfaceParadigm,
  setInterfaceParadigm,
  subscribeInterfaceParadigm,
} from './interface-paradigm-preferences';
