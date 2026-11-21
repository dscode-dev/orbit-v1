"use client";

/**
 * Drawer — generic right-side sheet shell.
 *
 * Shared base for detail/form drawers (customers, equipments, documents…).
 * Handles overlay click, Escape, scroll lock and the slide-in animation.
 */
import { useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

// Drawers podem ser empilhados (ex.: cadastro de cliente dentro do wizard de
// orçamento): a rolagem da página só é liberada quando o último deles fecha.
let openDrawers = 0;

export function Drawer({
  open,
  onClose,
  title,
  eyebrow,
  children,
  footer,
  width = "max-w-xl",
  contentClassName = "overflow-y-auto p-5",
  dismissOnOverlayClick = false,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  eyebrow?: string;
  children: ReactNode;
  footer?: ReactNode;
  width?: string;
  /** Classes do corpo rolável. Permite que fluxos altos controlem seu próprio scroll. */
  contentClassName?: string;
  /**
   * Fechar ao clicar no overlay. Desligado por padrão para evitar que um clique
   * acidental fora do drawer descarte um formulário preenchido — o usuário fecha
   * pelo X, pelo botão de cancelar ou por Escape.
   */
  dismissOnOverlayClick?: boolean;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    openDrawers += 1;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      openDrawers = Math.max(0, openDrawers - 1);
      if (openDrawers === 0) document.body.style.overflow = "";
    };
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div className="fixed inset-0 z-50 flex">
      <div
        className="absolute inset-0 bg-black/50 backdrop-blur-sm animate-fade-in"
        onClick={dismissOnOverlayClick ? onClose : undefined}
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`relative ml-auto h-full w-full ${width} bg-[var(--color-background)] border-l border-[var(--color-border)] shadow-2xl flex flex-col animate-slide-up`}
      >
        <div className="flex items-start justify-between gap-4 p-5 border-b border-[var(--color-border)]">
          <div className="min-w-0">
            {eyebrow && <p className="text-caption uppercase tracking-wider">{eyebrow}</p>}
            <h2 className="text-section-title truncate">{title}</h2>
          </div>
          <button onClick={onClose} aria-label="Fechar" className="rounded-md p-2 hover:bg-[var(--color-muted)] shrink-0">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className={`min-h-0 flex-1 ${contentClassName}`}>{children}</div>

        {footer && (
          <div className="border-t border-[var(--color-border)] p-4 flex flex-wrap items-center justify-end gap-2">{footer}</div>
        )}
      </aside>
    </div>,
    document.body,
  );
}
