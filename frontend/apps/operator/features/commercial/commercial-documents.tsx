"use client";

/**
 * Documentos comerciais no mobile (Recibo e Orçamento).
 *
 * Disponível somente para OWNER/MANAGER — técnicos em campo não criam nem
 * visualizam documentos financeiros. O backend aplica a mesma regra
 * (RECEIPT/BUDGET exigem OWNER ou MANAGER); aqui apenas escondemos a UI.
 *
 * Os wizards são os mesmos da Platform (ReportWorkflowDrawer/BudgetWizardDrawer),
 * para que regras de negócio, validações e numeração não divirjam entre os
 * ambientes. Esta camada acrescenta o que o campo precisa: entrada rápida e
 * compartilhamento nativo do PDF oficial ao final.
 */
import { useState } from "react";
import Link from "next/link";
import { CheckCircle2, ChevronRight, Download, FileText, Loader2, Pencil, ReceiptText, RefreshCw, Share2, ShieldAlert } from "lucide-react";
import { ReportWorkflowDrawer } from "@platform/components/report-center";
import { BudgetWizardDrawer } from "@platform/components/budget-wizard-drawer";
import { Drawer } from "@erp/ui/drawer";
import { useAuth } from "@erp/ui/auth/auth-provider";
import { StatusChip, type ChipTone } from "@erp/ui/status-chip";
import { SkeletonList } from "@erp/ui/skeletons";
import { ErrorState } from "@erp/ui/states";
import { DocumentViewer } from "@erp/ui/documents/document-viewer";
import {
  ApiClientError,
  budgetsApi,
  documentsApi,
  useQuery,
  type Budget,
  type BudgetStatus,
  type DocumentDownloadResult,
} from "@erp/api";
import { formatCurrencyBRL, formatDate } from "@erp/utils";
import { SHARE_FALLBACK_MESSAGE, downloadFile, pdfFile, sharePdf } from "@operator/lib/pdf-share";

/** Somente owner/manager emitem Recibo e Orçamento no app. */
export function useCanIssueCommercialDocuments(): boolean {
  const { hasRole } = useAuth();
  return hasRole("OWNER", "MANAGER");
}

export function budgetNumber(budget: Pick<Budget, "number">): string {
  return `ORC-${String(budget.number).padStart(6, "0")}`;
}

const BUDGET_STATUS: Record<BudgetStatus, { label: string; tone: ChipTone }> = {
  DRAFT: { label: "Rascunho", tone: "neutral" },
  PENDING: { label: "Pendente", tone: "warning" },
  APPROVED: { label: "Aprovado", tone: "success" },
  REJECTED: { label: "Rejeitado", tone: "danger" },
  EXPIRED: { label: "Vencido", tone: "danger" },
  CANCELED: { label: "Cancelado", tone: "danger" },
};

type Flow = "RECEIPT" | "BUDGET" | null;
type Issued = { kind: "RECEIPT"; documentId: string; number: string } | { kind: "BUDGET"; budget: Budget } | null;

/**
 * Pontos de entrada + wizards + tela de compartilhamento.
 * `cards`: lista grande (tela "O que você vai realizar?"); `inline`: dois botões (Documentos).
 */
export function CommercialDocumentActions({
  layout,
  onChanged,
  showDocumentsLink = true,
}: {
  layout: "cards" | "inline";
  onChanged?: () => void;
  showDocumentsLink?: boolean;
}) {
  const canIssue = useCanIssueCommercialDocuments();
  const [flow, setFlow] = useState<Flow>(null);
  const [issued, setIssued] = useState<Issued>(null);
  if (!canIssue) return null;

  return (
    <>
      {layout === "cards" ? (
        <section className="space-y-2" aria-label="Documentos comerciais">
          <p className="pt-2 text-caption uppercase tracking-wider">Documentos comerciais</p>
          <EntryCard icon={ReceiptText} title="Recibo" subtitle="Emitir recibo de serviço, venda ou avulso" onClick={() => setFlow("RECEIPT")} />
          <EntryCard icon={FileText} title="Orçamento" subtitle="Montar proposta com serviços, materiais e condições" onClick={() => setFlow("BUDGET")} />
        </section>
      ) : (
        <div className="grid grid-cols-2 gap-2">
          <EntryButton icon={ReceiptText} label="Novo recibo" onClick={() => setFlow("RECEIPT")} />
          <EntryButton icon={FileText} label="Novo orçamento" onClick={() => setFlow("BUDGET")} />
        </div>
      )}

      {flow === "RECEIPT" && (
        <ReportWorkflowDrawer
          type="RECEIPT"
          onClose={() => setFlow(null)}
          onRendered={(document) => {
            setFlow(null);
            setIssued({ kind: "RECEIPT", documentId: document.id, number: document.number });
            onChanged?.();
          }}
        />
      )}

      <BudgetWizardDrawer
        open={flow === "BUDGET"}
        onClose={() => setFlow(null)}
        onSaved={(budget) => {
          setFlow(null);
          setIssued({ kind: "BUDGET", budget });
          onChanged?.();
        }}
      />

      {issued?.kind === "RECEIPT" && (
        <IssuedReceiptSheet
          documentId={issued.documentId}
          number={issued.number}
          showDocumentsLink={showDocumentsLink}
          onClose={() => setIssued(null)}
        />
      )}
      {issued?.kind === "BUDGET" && (
        <BudgetPdfSheet
          budget={issued.budget}
          justCreated
          showDocumentsLink={showDocumentsLink}
          onChanged={onChanged}
          onClose={() => setIssued(null)}
        />
      )}
    </>
  );
}

/* ---------- Recibo emitido ---------- */

function IssuedReceiptSheet({
  documentId,
  number,
  showDocumentsLink,
  onClose,
}: {
  documentId: string;
  number: string;
  showDocumentsLink: boolean;
  onClose: () => void;
}) {
  return (
    <Drawer open onClose={onClose} eyebrow="Recibo" title={number} width="max-w-lg">
      <div className="space-y-5 text-center">
        <SuccessBadge title="Recibo emitido" number={number} description="PDF oficial gerado. Compartilhe com o cliente ou baixe agora mesmo." />
        <PdfActions
          title={number}
          text={`Recibo ${number}`}
          fetchPdf={() => documentsApi.downloadDocument(documentId)}
        />
        <FooterLinks showDocumentsLink={showDocumentsLink} onClose={onClose} />
      </div>
    </Drawer>
  );
}

/* ---------- Orçamento: emissão, compartilhamento e download ---------- */

/**
 * Orçamento salvo (rascunho) ou existente: gera o PDF oficial quando necessário
 * e então compartilha/baixa. Orçamentos cancelados ou recusados não geram PDF.
 */
export function BudgetPdfSheet({
  budget: initial,
  justCreated = false,
  showDocumentsLink = true,
  onChanged,
  onClose,
}: {
  budget: Budget;
  justCreated?: boolean;
  showDocumentsLink?: boolean;
  onChanged?: () => void;
  onClose: () => void;
}) {
  const [budget, setBudget] = useState(initial);
  const [rendering, setRendering] = useState(false);
  const [editing, setEditing] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const number = budgetNumber(budget);
  const blocked = budget.status === "CANCELED" || budget.status === "REJECTED";
  const stale = budget.document?.editorialStatus === "STALE";
  const ready = Boolean(budget.document?.renderedAt) && !stale;
  // Mesma regra da Platform: depois de emitido, o orçamento não é mais editado.
  const editable = !budget.document?.renderedAt && (budget.status === "DRAFT" || budget.status === "PENDING");
  const status = BUDGET_STATUS[budget.status];

  async function render() {
    setRendering(true);
    setError(null);
    try {
      await budgetsApi.renderBudget(budget.id);
      setBudget(await budgetsApi.getBudget(budget.id));
      onChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível gerar o PDF do orçamento.");
    } finally {
      setRendering(false);
    }
  }

  return (
    <>
      <Drawer open={!editing} onClose={onClose} eyebrow="Orçamento" title={number} width="max-w-lg">
        <div className="space-y-5">
          {justCreated && (
            <SuccessBadge
              title={ready ? "Orçamento emitido" : "Orçamento salvo"}
              number={number}
              description={ready ? "PDF oficial disponível para o cliente." : "Gere o PDF oficial para compartilhar com o cliente."}
            />
          )}

          <section className="space-y-2 rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-card)] p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="truncate font-semibold">{budget.title}</p>
                <p className="truncate text-caption">{budget.customer?.tradeName || budget.customer?.name || "Cliente"} · {formatDate(budget.issuedAt)}</p>
              </div>
              <StatusChip tone={status.tone} dot>{status.label}</StatusChip>
            </div>
            <div className="flex items-baseline justify-between border-t border-[var(--color-border)] pt-2">
              <span className="text-caption">Valor total</span>
              <strong className="text-lg">{formatCurrencyBRL(Number(budget.total))}</strong>
            </div>
          </section>

          {error && <Notice tone="danger">{error}</Notice>}

          {blocked ? (
            <Notice tone="warning">Orçamentos cancelados ou recusados não geram PDF.</Notice>
          ) : ready ? (
            <PdfActions
              title={number}
              text={`Orçamento ${number}${budget.customer?.name ? ` — ${budget.customer.name}` : ""}`}
              fetchPdf={() => budgetsApi.downloadBudget(budget.id)}
            />
          ) : (
            <div className="space-y-2">
              {stale && <Notice tone="warning">O PDF ficou desatualizado após alterações. Gere novamente antes de compartilhar.</Notice>}
              <button type="button" onClick={() => void render()} disabled={rendering} className={primaryBtn}>
                {rendering ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                {rendering ? "Gerando PDF…" : stale ? "Gerar PDF novamente" : "Gerar PDF oficial"}
              </button>
              {editable && (
                <button type="button" onClick={() => setEditing(true)} disabled={rendering} className={secondaryBtn}>
                  <Pencil className="h-4 w-4" /> Editar orçamento
                </button>
              )}
              {editable && <p className="text-caption text-center">Depois de gerar o PDF oficial, o orçamento não pode mais ser editado.</p>}
            </div>
          )}

          {budget.document?.id && (
            <details className="rounded-[var(--radius-lg)] border border-[var(--color-border)]" onToggle={(event) => setPreviewOpen(event.currentTarget.open)}>
              <summary className="cursor-pointer px-4 py-3 text-sm font-medium">Visualizar documento</summary>
              {/* Montado só quando aberto: evita buscar a prévia sem necessidade. */}
              {previewOpen && (
                <div className="border-t border-[var(--color-border)] p-2">
                  <DocumentViewer source={{ documentId: budget.document.id }} title={number} canRender={false} canDownload={false} />
                </div>
              )}
            </details>
          )}

          <FooterLinks showDocumentsLink={showDocumentsLink} onClose={onClose} />
        </div>
      </Drawer>
      <BudgetWizardDrawer
        open={editing}
        budget={budget}
        onClose={() => setEditing(false)}
        onSaved={(saved) => {
          setBudget(saved);
          setEditing(false);
          onChanged?.();
        }}
      />
    </>
  );
}

/** Orçamentos do cliente selecionado (página Documentos), só para owner/manager. */
export function CustomerBudgetsSection({ customerId, refreshKey = 0 }: { customerId: string; refreshKey?: number }) {
  const [selected, setSelected] = useState<Budget | null>(null);
  const budgets = useQuery((signal) => budgetsApi.listBudgets({ customerId, limit: 50, signal }), [customerId, refreshKey]);
  const items = budgets.data?.items ?? [];

  return (
    <section className="space-y-2" aria-label="Orçamentos do cliente">
      <h2 className="text-sm font-semibold">Orçamentos</h2>
      {budgets.loading && !budgets.data ? (
        <SkeletonList rows={2} />
      ) : budgets.error && !budgets.data ? (
        <ErrorState error={budgets.error} onRetry={budgets.refetch} />
      ) : items.length === 0 ? (
        <p className="rounded-[var(--radius-md)] border border-dashed border-[var(--color-border)] p-3 text-center text-caption">Nenhum orçamento para este cliente.</p>
      ) : (
        <ul className="space-y-2">
          {items.map((budget) => {
            const status = BUDGET_STATUS[budget.status];
            const hasPdf = Boolean(budget.document?.renderedAt) && budget.document?.editorialStatus !== "STALE";
            return (
              <li key={budget.id}>
                <button type="button" onClick={() => setSelected(budget)} className="flex w-full items-center gap-3 rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-card)] p-3.5 text-left active:scale-[0.99] transition-transform">
                  <span className="grid h-10 w-10 shrink-0 place-items-center rounded-[var(--radius-md)] bg-[var(--color-muted)] text-[var(--color-muted-foreground)]"><FileText className="h-5 w-5" /></span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{budgetNumber(budget)} · {formatCurrencyBRL(Number(budget.total))}</span>
                    <span className="block truncate text-caption">{budget.title} · {formatDate(budget.issuedAt)}{hasPdf ? " · PDF disponível" : ""}</span>
                  </span>
                  <StatusChip tone={status.tone} dot>{status.label}</StatusChip>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {selected && (
        <BudgetPdfSheet
          key={selected.id}
          budget={selected}
          showDocumentsLink={false}
          onChanged={budgets.refetch}
          onClose={() => setSelected(null)}
        />
      )}
    </section>
  );
}

/* ---------- peças compartilhadas ---------- */

function PdfActions({ title, text, fetchPdf }: { title: string; text: string; fetchPdf: () => Promise<DocumentDownloadResult> }) {
  const [busy, setBusy] = useState<"share" | "download" | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  async function run(action: "share" | "download") {
    setBusy(action);
    setMessage(null);
    try {
      const file = pdfFile(await fetchPdf(), title);
      if (action === "download") downloadFile(file);
      else if ((await sharePdf(file, title, text)) === "downloaded") setMessage(SHARE_FALLBACK_MESSAGE);
    } catch (cause) {
      setMessage(
        cause instanceof ApiClientError && cause.code === "DOCUMENT_STALE"
          ? "O PDF ficou desatualizado. Gere novamente antes de compartilhar."
          : cause instanceof Error
            ? cause.message
            : "Não foi possível obter o PDF.",
      );
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex gap-2">
        <button type="button" onClick={() => void run("share")} disabled={busy !== null} className={`${primaryBtnBase} flex-1`}>
          {busy === "share" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Share2 className="h-4 w-4" />} Compartilhar
        </button>
        <button type="button" onClick={() => void run("download")} disabled={busy !== null} className={secondaryBtnBase}>
          {busy === "download" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />} Baixar
        </button>
      </div>
      {message && <Notice tone="warning">{message}</Notice>}
    </div>
  );
}

function SuccessBadge({ title, number, description }: { title: string; number: string; description: string }) {
  return (
    <div className="text-center">
      <div className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-[var(--color-success)]/12 text-[var(--color-success)]">
        <CheckCircle2 className="h-8 w-8" />
      </div>
      <h3 className="mt-3 text-section-title">{title}</h3>
      <p className="mt-2 inline-flex items-center gap-1.5 rounded-full border border-[var(--color-primary)]/30 bg-[var(--color-primary)]/10 px-3 py-1 text-sm font-medium text-[var(--color-primary)]">
        <FileText className="h-4 w-4" /> {number}
      </p>
      <p className="mt-2 text-sm text-[var(--color-muted-foreground)]">{description}</p>
    </div>
  );
}

function FooterLinks({ showDocumentsLink, onClose }: { showDocumentsLink: boolean; onClose: () => void }) {
  return (
    <div className="space-y-2">
      {showDocumentsLink && (
        <Link href="/operator/documents" className={secondaryBtn}>Ver em Documentos</Link>
      )}
      <button type="button" onClick={onClose} className={secondaryBtn}>Fechar</button>
    </div>
  );
}

function Notice({ tone, children }: { tone: "warning" | "danger"; children: React.ReactNode }) {
  const colors =
    tone === "danger"
      ? "border-[var(--color-danger)]/30 bg-[var(--color-danger)]/10 text-[var(--color-danger)]"
      : "border-[var(--color-warning)]/30 bg-[var(--color-warning)]/10 text-[var(--color-warning)]";
  return (
    <p className={`flex items-start gap-2 rounded-[var(--radius-md)] border px-3 py-2 text-left text-sm ${colors}`}>
      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

function EntryCard({ icon: Icon, title, subtitle, onClick }: { icon: typeof FileText; title: string; subtitle: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex w-full items-center gap-3 rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-card)] p-4 text-left active:scale-[0.99]">
      <span className="grid h-11 w-11 place-items-center rounded-[var(--radius-md)] bg-[var(--color-primary)]/10 text-[var(--color-primary)]"><Icon className="h-5 w-5" /></span>
      <span className="min-w-0 flex-1"><span className="block font-semibold">{title}</span><span className="block text-xs text-[var(--color-muted-foreground)]">{subtitle}</span></span>
      <ChevronRight className="h-5 w-5 text-[var(--color-muted-foreground)]" />
    </button>
  );
}

function EntryButton({ icon: Icon, label, onClick }: { icon: typeof FileText; label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="inline-flex h-11 items-center justify-center gap-2 rounded-[var(--radius-md)] border border-[var(--color-primary)]/30 bg-[var(--color-primary)]/10 px-3 text-sm font-semibold text-[var(--color-primary)] active:scale-[0.98]">
      <Icon className="h-4 w-4" /> {label}
    </button>
  );
}

const primaryBtnBase =
  "inline-flex h-12 items-center justify-center gap-2 rounded-[var(--radius-md)] bg-[var(--color-primary)] px-4 text-sm font-semibold text-[var(--color-primary-foreground)] active:scale-[0.99] disabled:opacity-60";
const secondaryBtnBase =
  "inline-flex h-12 items-center justify-center gap-2 rounded-[var(--radius-md)] border border-[var(--color-border)] px-4 text-sm font-medium hover:bg-[var(--color-muted)] disabled:opacity-60";
const primaryBtn = `${primaryBtnBase} w-full`;
const secondaryBtn = `${secondaryBtnBase} w-full`;
