import { X } from "@phosphor-icons/react/X";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

export type ToastVariant = "info" | "success" | "warning" | "error";

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastInput {
  id?: string;
  title: string;
  description?: string;
  variant?: ToastVariant;
  durationMs?: number;
  action?: ToastAction;
}

export interface ToastItem extends ToastInput {
  id: string;
  variant: ToastVariant;
  durationMs: number;
}

export interface ToastContextValue {
  toasts: readonly ToastItem[];
  push: (input: ToastInput) => string;
  dismiss: (id: string) => void;
  clear: () => void;
}

const MAX_VISIBLE_TOASTS = 5;
const DEFAULT_DURATION_MS = 4500;

const ToastContext = createContext<ToastContextValue | null>(null);

function nextToastId(): string {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return globalThis.crypto.randomUUID();
  }
  return `toast-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const timers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const dismiss = useCallback((id: string) => {
    const timer = timers.current.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const clear = useCallback(() => {
    for (const timer of timers.current.values()) clearTimeout(timer);
    timers.current.clear();
    setToasts([]);
  }, []);

  const push = useCallback(
    (input: ToastInput): string => {
      const id = input.id ?? nextToastId();
      const variant: ToastVariant = input.variant ?? "info";
      const durationMs =
        input.durationMs ?? (variant === "error" ? 0 : DEFAULT_DURATION_MS);

      const next: ToastItem = {
        ...input,
        id,
        variant,
        durationMs,
      };

      const existingTimer = timers.current.get(id);
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer);
        timers.current.delete(id);
      }

      setToasts((prev) => {
        const withoutSame = prev.filter((item) => item.id !== id);
        const dropped = withoutSame.slice(
          0,
          Math.max(0, withoutSame.length - (MAX_VISIBLE_TOASTS - 1)),
        );
        for (const item of dropped) {
          const timer = timers.current.get(item.id);
          if (timer !== undefined) {
            clearTimeout(timer);
            timers.current.delete(item.id);
          }
        }
        return [...withoutSame.slice(-(MAX_VISIBLE_TOASTS - 1)), next];
      });

      if (durationMs > 0) {
        const timer = setTimeout(() => {
          timers.current.delete(id);
          dismiss(id);
        }, durationMs);
        timers.current.set(id, timer);
      }

      return id;
    },
    [dismiss],
  );

  useEffect(() => clear, [clear]);

  const value = useMemo<ToastContextValue>(
    () => ({ toasts, push, dismiss, clear }),
    [toasts, push, dismiss, clear],
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="oe-toast-region" aria-label="Notifications">
        {toasts.map((item) => {
          const isAssertive =
            item.variant === "error" || item.variant === "warning";
          return (
            <div
              key={item.id}
              className="oe-toast"
              data-variant={item.variant}
              role={isAssertive ? "alert" : "status"}
              aria-live={isAssertive ? "assertive" : "polite"}
            >
              <div className="oe-toast-body">
                <div className="oe-toast-title">{item.title}</div>
                {item.description && (
                  <div className="oe-toast-desc">{item.description}</div>
                )}
              </div>
              <div className="oe-toast-actions">
                {item.action && (
                  <button
                    type="button"
                    className="oe-toast-action-btn"
                    onClick={() => {
                      item.action?.onClick();
                      dismiss(item.id);
                    }}
                  >
                    {item.action.label}
                  </button>
                )}
                <button
                  type="button"
                  className="oe-toast-dismiss"
                  aria-label="Dismiss notification"
                  onClick={() => dismiss(item.id)}
                >
                  <X size={13} weight="bold" aria-hidden="true" />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error("useToast must be used within a ToastProvider.");
  }
  return ctx;
}
