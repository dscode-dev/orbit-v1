"use client";

import { useState } from "react";
import { UserRoundCheck } from "lucide-react";
import { customersApi, errorMessage, type Customer } from "@erp/api";
import { Gate } from "@erp/ui/auth/gate";
import { ConfirmDialog } from "@erp/ui/confirm-dialog";
import { StatusChip } from "@erp/ui/status-chip";

export function CustomerRegistrationReview({
  customer,
  onApproved,
}: {
  customer: Customer;
  onApproved: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!customer.pendingReview) return null;

  async function approve() {
    setError(null);
    try {
      await customersApi.approveRegistration(customer.id);
      onApproved();
    } catch (cause) {
      setError(errorMessage(cause));
      throw cause;
    }
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-card)] p-3">
      <StatusChip tone="warning">Em revisão</StatusChip>
      <Gate roles={["OWNER", "MANAGER"]}>
        <button type="button" className="btn-primary" onClick={() => setOpen(true)}>
          <UserRoundCheck className="h-4 w-4" aria-hidden="true" /> Aprovar cadastro
        </button>
        <ConfirmDialog
          open={open}
          title="Aprovar cadastro?"
          description={
            <>
              <p>Confirme que você revisou os dados de {customer.name}.</p>
              {error && <p role="alert" className="mt-2 text-[var(--color-danger)]">{error}</p>}
            </>
          }
          confirmLabel="Aprovar cadastro"
          onClose={() => {
            setOpen(false);
            setError(null);
          }}
          onConfirm={approve}
        />
      </Gate>
    </div>
  );
}
