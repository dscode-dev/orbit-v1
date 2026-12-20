"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Building2, ChevronRight, UserPlus } from "lucide-react";
import { CustomerFormDrawer } from "@platform/components/customer-form-drawer";
import { CustomerRegistrationLink } from "@platform/components/customer-registration-link";
import { Pagination } from "@platform/components/pagination";
import { useAuth } from "@erp/ui/auth/auth-provider";
import { SearchInput } from "@erp/ui/search-input";
import { SkeletonList } from "@erp/ui/skeletons";
import { EmptyState } from "@erp/ui/empty-state";
import { ErrorState } from "@erp/ui/states";
import { StatusChip } from "@erp/ui/status-chip";
import { customersApi, useQuery } from "@erp/api";
import { useDebounce } from "@erp/utils";

export default function OperatorClientesPage() {
  const router = useRouter();
  // Cadastro completo de cliente: mesma regra do backend (POST /customers é OWNER/MANAGER).
  // Técnicos seguem com o cadastro avulso dentro do atendimento.
  const { hasRole } = useAuth();
  const canCreate = hasRole("OWNER", "MANAGER");
  const [creating, setCreating] = useState(false);
  const [search, setSearch] = useState("");
  const [review, setReview] = useState(false);
  const [page, setPage] = useState(1);
  const debounced = useDebounce(search, 300);
  const list = useQuery(
    (signal) => customersApi.listCustomers({
      page,
      limit: 30,
      search: debounced || undefined,
      pendingReview: canCreate && review ? true : undefined,
      signal,
    }),
    [debounced, canCreate, review, page],
    { refetchOnFocus: true },
  );

  return (
    <div className="px-4 pt-4 pb-24 space-y-4">
      <header className="space-y-3">
        <div className="min-w-0">
          <h1 className="text-[22px] font-semibold tracking-tight">Clientes</h1>
          <p className="text-caption">Consulta rápida em campo.</p>
        </div>
        {canCreate && (
          <div className="flex flex-wrap gap-2">
            <CustomerRegistrationLink />
            <button type="button" onClick={() => setCreating(true)} className="btn-primary">
              <UserPlus className="h-4 w-4" /> Novo cliente
            </button>
          </div>
        )}
      </header>

      <div className="sticky top-12 z-10 -mx-4 px-4 py-2 bg-[var(--color-background)]/95 backdrop-blur">
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput
            value={search}
            onChange={(value) => {
              setSearch(value);
              setPage(1);
            }}
            placeholder="Nome, telefone ou CNPJ…"
            className="min-w-0 flex-1 [&_input]:min-w-0"
          />
          {canCreate && (
            <select
              aria-label="Status dos clientes"
              value={review ? "review" : "active"}
              onChange={(event) => {
                setReview(event.target.value === "review");
                setPage(1);
              }}
              className="h-10 rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-card)] px-2 text-sm"
            >
              <option value="active">Ativos</option>
              <option value="review">Em revisão</option>
            </select>
          )}
        </div>
      </div>

      {list.loading ? (
        <SkeletonList rows={6} />
      ) : list.error ? (
        <ErrorState error={list.error} onRetry={list.refetch} />
      ) : (list.data?.items.length ?? 0) === 0 ? (
        <EmptyState
          icon={Building2}
          title={review ? "Nenhum cadastro em revisão" : "Nenhum cliente"}
          description={debounced ? "Ajuste a busca." : undefined}
        />
      ) : (
        <ul className="space-y-2">
          {(list.data?.items ?? []).map((c) => (
            <li key={c.id}>
              <Link href={`/operator/clientes/${c.id}`} className="flex items-center gap-3 rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-card)] p-3.5 active:scale-[0.99] transition-transform">
                <span className="h-10 w-10 rounded-[var(--radius-md)] bg-[var(--color-muted)] grid place-items-center text-[var(--color-muted-foreground)] shrink-0"><Building2 className="h-5 w-5" /></span>
                <span className="min-w-0 flex-1">
                  <span className="block font-medium truncate">{c.name}</span>
                  <span className="block text-caption truncate">{c.cnpj ?? c.cpf ?? c.phone ?? c.email ?? "—"}</span>
                  {c.pendingReview && <StatusChip tone="warning">Em revisão</StatusChip>}
                </span>
                <ChevronRight className="h-5 w-5 text-[var(--color-muted-foreground)]" />
              </Link>
            </li>
          ))}
        </ul>
      )}
      {!list.loading && !list.error && list.data && list.data.pagination.totalPages > 1 && (
        <Pagination pagination={list.data.pagination} onPageChange={setPage} />
      )}

      {canCreate && (
        <CustomerFormDrawer
          open={creating}
          onClose={() => setCreating(false)}
          onSaved={(customer) => {
            list.refetch();
            // Abre o cadastro recém-criado para seguir com equipamentos, orçamento etc.
            if (customer) router.push(`/operator/clientes/${customer.id}`);
          }}
        />
      )}
    </div>
  );
}
