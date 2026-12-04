import type { ReactNode } from 'react';
import DialogShell, { type DialogShellProps } from './DialogShell';
import { InputSettingsRow, InputSettingsStack } from './InputSettingsFields';
import { InputSettingsLayout } from './InputSettingsLayout';

type WorkspaceChoiceDialogProps = Pick<DialogShellProps, 'onCancel' | 'ownerDocument' | 'initialFocus' | 'onKeyDown'> & {
  title: string;
  ariaLabel?: string;
  className?: string;
  children?: ReactNode;
  actions: ReactNode;
};

/** The workspace's project confirmation layout; callers own their drafts and decisions. */
export default function WorkspaceChoiceDialog({ title, ariaLabel, className, children, actions, ...dialog }: WorkspaceChoiceDialogProps) {
  return <DialogShell {...dialog} aria-label={ariaLabel ?? title}
    className={className ? 'modal workspace-import-choice ' + className : 'modal workspace-import-choice'}
    backdropClassName="modal-backdrop">
    <header><h2>{title}</h2></header>
    <InputSettingsLayout><InputSettingsStack>
      {children}
      <InputSettingsRow variant="actions">{actions}</InputSettingsRow>
    </InputSettingsStack></InputSettingsLayout>
  </DialogShell>;
}
