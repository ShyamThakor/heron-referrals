import { useId, useLayoutEffect, type FormEventHandler, type ReactNode, type RefObject } from 'react';
import { Icon } from './Icon';

export function FormModal({ dialog, title, saving, onDismiss, onSubmit, footer, children, wide }: {
  dialog: RefObject<HTMLDialogElement | null>;
  title: string;
  saving: boolean;
  onDismiss: () => void;
  onSubmit: FormEventHandler<HTMLFormElement>;
  footer: ReactNode;
  children: ReactNode;
  wide?: boolean;
}) {
  const titleId = useId();

  useLayoutEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    return () => modal?.close();
  }, [dialog]);

  return (
    <dialog ref={dialog} className={wide ? 'form-modal form-modal-wide' : 'form-modal'} aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); onDismiss(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onDismiss(); }}>
      <form className="form-modal-form" onSubmit={onSubmit}>
        <header className="form-modal-header">
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="secondary icon-button" aria-label={`Close ${title.toLowerCase()}`} disabled={saving}
            onClick={onDismiss}><Icon name="close" /></button>
        </header>
        <div className="form-stack form-modal-fields">{children}</div>
        <footer className="form-modal-footer">{footer}</footer>
      </form>
    </dialog>
  );
}
