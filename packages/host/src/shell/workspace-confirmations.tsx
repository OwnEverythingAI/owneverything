import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useRouterState } from "@tanstack/react-router";
import type {
  ConfirmationRequest,
  ConfirmAction,
} from "@owneverything/core/web";
import { WorkspaceDialog } from "./workspace-dialog.tsx";

const ConfirmationContext = createContext<ConfirmAction | undefined>(undefined);
export const useConfirmation = () => useContext(ConfirmationContext);
type Pending = {
  id: number;
  request: ConfirmationRequest;
  resolve(approved: boolean): void;
  focus: HTMLElement | null;
  path: string;
};
/** One explicit choice at a time; callers retain responsibility for the operation. */
export function WorkspaceConfirmations({ children }: { children: ReactNode }) {
  const path = useRouterState({ select: (state) => state.location.pathname });
  const currentPath = useRef(path);
  currentPath.current = path;
  const pending = useRef<Pending | null>(null);
  const sequence = useRef(0);
  const [visible, setVisible] = useState<Pending | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const confirm = useCallback<ConfirmAction>((request) => {
    if (pending.current) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const next = {
        id: ++sequence.current,
        request,
        resolve,
        focus:
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null,
        path: currentPath.current,
      };
      pending.current = next;
      setVisible(next);
    });
  }, []);
  const finish = useCallback((id: number, approved: boolean) => {
    const current = pending.current;
    if (!current || current.id !== id) return;
    pending.current = null;
    setVisible(null);
    current.resolve(approved);
    requestAnimationFrame(() => {
      if (current.focus?.isConnected) current.focus.focus();
    });
  }, []);
  useEffect(() => {
    if (!visible) return;
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, [visible?.id]);
  useEffect(() => {
    const current = pending.current;
    if (current && current.path !== path) finish(current.id, false);
  }, [path, finish]);
  useEffect(
    () => () => {
      pending.current?.resolve(false);
      pending.current = null;
    },
    [],
  );
  return (
    <ConfirmationContext.Provider value={confirm}>
      {children}
      {visible && (
        <WorkspaceDialog
          key={visible.id}
          ref={dialog}
          className="workspace-confirmation"
          aria-labelledby="workspace-confirmation-title"
          aria-describedby="workspace-confirmation-message"
          onCancel={(event) => {
            event.preventDefault();
            finish(visible.id, false);
          }}
          onClose={() => finish(visible.id, false)}
        >
          <h2 id="workspace-confirmation-title">{visible.request.title}</h2>
          <p id="workspace-confirmation-message">{visible.request.message}</p>
          <div className="dialog-actions">
            <button
              autoFocus
              className="quiet"
              type="button"
              onClick={() => finish(visible.id, false)}
            >
              {visible.request.cancelLabel ?? "Cancel"}
            </button>
            <button
              className={
                visible.request.tone === "danger" ? "danger primary" : "primary"
              }
              type="button"
              onClick={() => finish(visible.id, true)}
            >
              {visible.request.confirmLabel ?? "Continue"}
            </button>
          </div>
        </WorkspaceDialog>
      )}
    </ConfirmationContext.Provider>
  );
}
