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
  InputSettingsNumericControl,
  type InputSettingsCardProps,
} from './InputSettingsFields';

export {
  InputSettingsLayout,
  InputSettingsSection,
  InputSettingsAction,
  InputSettingsEnableCard,
  InputSettingsCheckbox,
  InputTaskChoice,
  InputSettingsAccordion,
  InputSettingsAccordionItem,
  type InputSettingsAccordionProps,
  type InputSettingsAccordionItemProps,
} from './InputSettingsLayout';

export {
  ComputeTaskProgress,
  ComputeErrorNotice,
  COMPUTE_TASK_PHASE_LABELS,
  formatComputeElapsed,
  type ComputeTaskState,
  type ComputeTaskProgressProps,
  type ComputeErrorNoticeProps,
} from './ComputeTaskProgress';

export {
  AtomSelectionInput,
  type AtomSelectionInputProps,
  type AnalysisAtomSelectionInputProps,
  type TaskAtomSelectionInputProps,
} from './AtomSelectionInput';
export { default as InteractiveSelectionField } from './InteractiveSelectionField';
export { useAnalysisAtomCapture } from './results/useAnalysisAtomCapture';

export { default as NumericInput, type NumericInputProps, type NumericInputSize } from './NumericInput';
export {
  EsRangeSlider,
  SliderNumberInput,
  type EsRangeSliderProps,
  type SliderNumberInputProps,
} from './SliderNumberInput';
export { default as OpusInfoBadge } from './OpusInfoBadge';
export { DismissibleNotice } from './DismissibleNotice';
export { default as DialogShell, DialogSurface } from './DialogShell';
export { WorkflowSessionBar, WorkflowContentCard } from './WorkflowPresentation';
export { default as WorkspaceDayNightToggle } from './WorkspaceDayNightToggle';
export { WorkspaceColumns, WorkspaceColumnDivider, useWorkspaceColumns } from './modeling/WorkspaceColumns';
export {
  ActiveViewportOverlayRegistry,
  ActiveViewportOverlayProvider,
  useActiveViewportOverlayRegistry,
  useActiveViewportOverlay,
  type ViewportOverlayDomain,
  type ActiveViewportOverlayDescriptor,
  type ActiveViewportOverlayCleanup,
  type UseActiveViewportOverlayOptions,
} from './modeling/ActiveViewportOverlayCoordinator';
export {
  identityCameraView,
  createSharedTrackball3DController,
  useSharedTrackball3D,
  type CameraView,
  type SharedTrackball3DState,
  type SharedTrackball3DOptions,
  type SharedTrackball3DController,
} from './modeling/useSharedTrackball3D';
export {
  default as WorkspaceTab,
  WorkspaceTabCloseIcon,
  WorkspaceTabDetachButton,
} from './modeling/WorkspaceTab';
export { default as ModelViewToolbar } from './modeling/ModelViewToolbar';
export { default as CanvasClearToolbar } from './modeling/CanvasClearToolbar';
export { default as CompactModelLegend } from './modeling/CompactModelLegend';
export { default as PhysicalAxesOverlay } from './modeling/PhysicalAxesOverlay';
export { default as Fragment3DPreview } from './modeling/Fragment3DPreview';
export { default as SurfaceAppearance3DPreview } from './results/SurfaceAppearance3DPreview';
export { AnalysisCardDeck, ANALYSIS_ENTRIES } from './results/PostprocessDisplayPanel';
export {
  ScientificPlot,
  buildScientificPlotAppearanceKey,
  type ScientificPlotProps,
  type ScientificPlotPoint,
  type ScientificPlotSeries,
  type ScientificPlotViewport,
  type ScientificRasterLayer,
  type ScientificPlotAspectGuard,
  type ScientificBandKPoint,
  type ScientificBandGapMarker,
  type ScientificBandStructureConfig,
} from './results/ScientificPlot';
export {
  BandGapSummaryTable,
  type BandGapSummaryTableProps,
} from './results/BandGapSummaryTable';
export {
  SCIENTIFIC_PLOT_LIGHT_PALETTE,
  SCIENTIFIC_PLOT_DARK_PALETTE,
  scientificPlotPalette,
  normalizeExportedPlotTheme,
  type ScientificPlotPalette,
} from './results/scientific-plot-theme';
export { AnalysisDrawer, type AnalysisDrawerProps } from './results/AnalysisDrawer';
export {
  OrbitalGroupComposer,
  evaluateOrbitalGroupFormula,
  nextOrbitalGroupName,
  formatOrbitalSelectionSummary,
  ORBITAL_SHELL_OPTIONS,
  ORBITAL_SUBSHELL_OPTIONS,
  type OrbitalShellId,
  type OrbitalSubshellId,
  type OrbitalSelectorToken,
  type OrbitalGroupDefinition,
  type OrbitalLinearCombination,
  type OrbitalGroupComposerMode,
  type OrbitalGroupComposerDensity,
  type OrbitalFormulaValidation,
  type OrbitalGroupComposerProps,
} from './results/OrbitalGroupComposer';
export { ScientificScatterPlot, type ScientificScatterPlotProps } from './results/ScientificScatterPlot';
export { ScientificDataTable, type ScientificDataTableProps } from './results/ScientificDataTable';
export {
  default as OrbitalList,
  orbitalListProjection,
  type OrbitalListProps,
  type OrbitalListExtraColumn,
} from './results/OrbitalList';
export {
  OrbitalAppearancePanel,
  OrbitalDrawOptions,
  OrbitalAppearanceOptions,
  DEFAULT_ORBITAL_LAYER,
  ORBITAL_COLOR_PRESETS,
  type OrbitalLayerSettings,
  type OrbitalPhaseMode,
} from './results/OrbitalAppearancePanel';
export { default as AnalysisColorbarOverlay, type AnalysisColorbarOverlayProps } from './results/AnalysisColorbarOverlay';
export {
  default as AnalysisColorbarLayoutControls,
  type AnalysisColorbarLayoutControlsProps,
} from './results/AnalysisColorbarLayoutControls';
export {
  DEFAULT_ANALYSIS_COLORBAR_LAYOUT,
  type AnalysisColorbarLayout,
} from './results/analysis-colorbar-layout';
export {
  SurfaceIsosurfaceSettingsDrawer,
  type SurfaceIsosurfacePresetFamily,
  type SurfaceIsosurfaceLayerState,
  type SurfaceIsosurfaceSettingsDrawerProps,
} from './results/SurfaceIsosurfaceSettingsDrawer';
export { VESTA_MESH_FINISH, vestaPresetCardsFor, vestaSurfacePreset, type VestaSurfacePresetId } from './results/vesta-surface-presets';
export { default as SurfaceAppearanceControls } from './results/SurfaceAppearanceControls';
export { default as MeshFinishControls } from './results/MeshFinishControls';
export { default as SaveSurfaceAppearanceDefault } from './results/SaveSurfaceAppearanceDefault';
export {
  CalculationQualityControl,
  SpatialGridSummary,
  type CalculationQualityTier,
  type CalculationQualityOption,
  type SpatialGridPreview,
} from './results/AnalysisTaskLayout';
export {
  DynamicQualityControl,
  DEFAULT_MOLECULAR_QUALITY_PROFILES,
  DEFAULT_PERIODIC_QUALITY_PROFILES,
  type GridDomainSpec,
  type QualityProfile,
  type ComputeEngineCapabilities,
  type OrbitalFieldProvider,
} from './results/compute-quality-profiles';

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
