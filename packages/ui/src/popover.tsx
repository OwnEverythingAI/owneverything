import {
  autoUpdate,
  flip,
  FloatingFocusManager,
  FloatingPortal,
  offset,
  shift,
  useClick,
  useDismiss,
  useFloating,
  useInteractions,
  useRole,
  type Placement,
} from "@floating-ui/react";
import {
  cloneElement,
  isValidElement,
  useCallback,
  useMemo,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";

export interface PopoverProps {
  trigger: ReactNode | ((props: { open: boolean }) => ReactNode);
  children: ReactNode | ((controls: { close: () => void }) => ReactNode);
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  placement?: Placement;
  align?: "start" | "end";
  role?: "dialog" | "menu" | "listbox";
  modal?: boolean;
  className?: string;
  ariaLabel?: string;
  disabled?: boolean;
  portalRoot?: HTMLElement | null;
}

export function resolvePopoverPortalRoot(
  referenceEl: Element | null,
  explicitRoot?: HTMLElement | null,
): HTMLElement | null {
  if (explicitRoot !== undefined) return explicitRoot;
  if (typeof document === "undefined" || !referenceEl) return null;
  return referenceEl.closest<HTMLElement>("dialog[open]");
}

export function Popover({
  trigger,
  children,
  open: controlledOpen,
  onOpenChange,
  placement,
  align,
  role = "dialog",
  modal = false,
  className,
  ariaLabel,
  disabled = false,
  portalRoot,
}: PopoverProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [referenceEl, setReferenceEl] = useState<HTMLElement | null>(null);

  const isOpen = controlledOpen ?? uncontrolledOpen;

  const setOpen = useCallback(
    (nextOpen: boolean) => {
      if (disabled && nextOpen) return;
      if (controlledOpen === undefined) {
        setUncontrolledOpen(nextOpen);
      }
      onOpenChange?.(nextOpen);
    },
    [controlledOpen, disabled, onOpenChange],
  );

  const resolvedPlacement: Placement =
    placement ?? (align === "end" ? "bottom-end" : "bottom-start");

  const { refs, floatingStyles, context } = useFloating({
    open: isOpen,
    onOpenChange: setOpen,
    placement: resolvedPlacement,
    whileElementsMounted: autoUpdate,
    middleware: [offset(6), flip(), shift({ padding: 8 })],
  });

  const click = useClick(context, { enabled: !disabled });
  const dismiss = useDismiss(context);
  const roleHook = useRole(context, { role });

  const { getReferenceProps, getFloatingProps } = useInteractions([
    click,
    dismiss,
    roleHook,
  ]);

  const setReferenceRef = useCallback(
    (node: HTMLElement | null) => {
      refs.setReference(node);
      setReferenceEl(node);
    },
    [refs],
  );

  const detectedPortalRoot = useMemo(
    () => resolvePopoverPortalRoot(referenceEl, portalRoot),
    [portalRoot, referenceEl, isOpen],
  );

  const renderedTrigger =
    typeof trigger === "function" ? trigger({ open: isOpen }) : trigger;

  const hasPopup =
    role === "menu" ? "menu" : role === "listbox" ? "listbox" : "dialog";

  const accessibleTrigger = isValidElement<Record<string, unknown>>(
    renderedTrigger,
  ) ? (
    cloneElement(renderedTrigger as ReactElement<Record<string, unknown>>, {
      "aria-expanded": isOpen,
      "aria-haspopup": hasPopup,
    })
  ) : (
    <button
      type="button"
      aria-expanded={isOpen}
      aria-haspopup={hasPopup}
      disabled={disabled}
    >
      {renderedTrigger}
    </button>
  );

  const close = useCallback(() => setOpen(false), [setOpen]);
  const content =
    typeof children === "function" ? children({ close }) : children;

  return (
    <>
      <span
        ref={setReferenceRef}
        className="oe-popover-anchor"
        {...getReferenceProps()}
      >
        {accessibleTrigger}
      </span>
      {isOpen && (
        <FloatingPortal root={detectedPortalRoot ?? undefined}>
          <FloatingFocusManager context={context} modal={modal}>
            <div
              ref={refs.setFloating}
              style={floatingStyles}
              className={className ? `oe-popover ${className}` : "oe-popover"}
              aria-label={ariaLabel}
              {...getFloatingProps()}
            >
              {content}
            </div>
          </FloatingFocusManager>
        </FloatingPortal>
      )}
    </>
  );
}
