import type { ReactNode } from 'react';
import type { Structure, Vector3 } from '../core/types';
import type { TaskSelectionHandle, TaskSelectionIntent } from '../modeling/contracts';
import type { OrderedAtomSelection } from '../modeling/application/region-selection';
import type {
  AnalysisSelectionIntent,
  AnalysisSelectionPort,
} from './analysis-selection-intent';
import InteractiveSelectionField from './InteractiveSelectionField';

interface AtomSelectionInputCommon {
  structure: Structure | null;
  label: string;
  rowId: string;
  atomIds: readonly string[];
  kind?: 'atoms' | 'coordinate';
  coordinateImages?: readonly Vector3[];
  orderedAtoms?: boolean;
  orderedAtomSelection?: OrderedAtomSelection;
  disabled?: boolean;
  placeholder?: string;
  onDraftChange?(ids: string[], images?: Vector3[]): void;
  onEnd?(result: 'confirmed' | 'cancelled'): void;
  onClear?(): void;
  clearLabel?: string;
  clearDisabled?: boolean;
  numberText?: string;
  onNumberTextChange?(text: string): void;
  /** Optional inline actions placed next to the selection controls on the same row. */
  extraActions?: ReactNode;
}

export interface AnalysisAtomSelectionInputProps extends AtomSelectionInputCommon {
  /** Shared bidirectional capture port returned by `useAnalysisAtomCapture`. */
  selectionPort: AnalysisSelectionPort;
  analysisPurpose?: AnalysisSelectionIntent['purpose'];
  onConfirm(ids: string[], images?: Vector3[]): void;
  engine?: never;
  purpose?: never;
  taskId?: never;
  onRequestSelection?: never;
}

export interface TaskAtomSelectionInputProps extends AtomSelectionInputCommon {
  engine: TaskSelectionIntent['engine'];
  purpose: TaskSelectionIntent['purpose'];
  taskId?: string;
  contextKey?: string;
  onRequestSelection?: (
    intent: TaskSelectionIntent & { initialImages?: Vector3[]; orderedAtoms?: boolean },
  ) => TaskSelectionHandle | void;
  onConfirm(
    ids: string[],
    assertCurrent: () => void,
    overwrite: boolean,
    images?: Vector3[],
  ): void;
  selectionPort?: never;
  analysisPurpose?: never;
}

export type AtomSelectionInputProps =
  | AnalysisAtomSelectionInputProps
  | TaskAtomSelectionInputProps;

/**
 * Turnkey one-line ES native bidirectional atom / fragment selection primitive (DEC-34 / J-13 FOUND-03).
 *
 * Wraps `<InteractiveSelectionField liveNumberDraft>` so analysis panels (CP2K bonding/IGMH,
 * L2 NBO/ESP/RESP, custom workflows) and input studios share one live bidirectional draft
 * between text range input (`1-5,8`) and 3D viewport amber-yellow + ✓ selection — eliminating
 * private `pickingTarget` states and rogue status banners.
 */
export function AtomSelectionInput(props: AtomSelectionInputProps) {
  const renderSelectionRow = props.extraActions
    ? (numberControl: ReactNode, actionButtons: ReactNode) => (
        <div className="interactive-selection-row">
          {numberControl}
          <span className="interactive-selection-actions">
            {actionButtons}
            {props.extraActions}
          </span>
        </div>
      )
    : undefined;

  if (props.selectionPort) {
    const { selectionPort, analysisPurpose, onConfirm, placeholder, extraActions: _extra, ...rest } = props;
    return (
      <InteractiveSelectionField
        {...rest}
        liveNumberDraft
        numberPlaceholder={placeholder ?? '如 1-5,8'}
        captureOwner={selectionPort.owner}
        contextKey={selectionPort.contextKey}
        analysisPurpose={analysisPurpose}
        onRequestAnalysisSelection={(intent) => selectionPort.requestSelection(intent)}
        onConfirm={(ids, assertCurrent, _overwrite, images) => {
          assertCurrent();
          onConfirm(ids, images);
        }}
        renderSelectionRow={renderSelectionRow}
      />
    );
  }

  const { engine, purpose, taskId, contextKey, onRequestSelection, onConfirm, placeholder, extraActions: _extra, ...rest } = props;
  return (
    <InteractiveSelectionField
      {...rest}
      liveNumberDraft
      numberPlaceholder={placeholder ?? '如 1-5,8'}
      engine={engine}
      purpose={purpose}
      taskId={taskId}
      contextKey={contextKey}
      onRequestSelection={onRequestSelection}
      onConfirm={onConfirm}
      renderSelectionRow={renderSelectionRow}
    />
  );
}

export default AtomSelectionInput;
