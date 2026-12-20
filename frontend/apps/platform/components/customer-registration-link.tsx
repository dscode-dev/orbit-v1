"use client";

import { useRef, useState } from "react";
import { Copy, Link2, Share2 } from "lucide-react";
import { customersApi, errorMessage } from "@erp/api";
import { Drawer } from "@erp/ui/drawer";

export function CustomerRegistrationLink() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn-secondary" onClick={() => setOpen(true)}>
        <Link2 className="h-4 w-4" aria-hidden="true" /> Link de cadastro
      </button>
      {open && <RegistrationLinkDrawer onClose={() => setOpen(false)} />}
    </>
  );
}

function RegistrationLinkDrawer({ onClose }: { onClose: () => void }) {
  const [invite, setInvite] = useState<{ url: string; expiresAt: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  async function generate() {
    setLoading(true);
    setError(null);
    try {
      const { token, expiresAt } = await customersApi.createRegistrationInvite();
      const url = new URL("/cadastro-cliente", window.location.origin);
      // O navegador mantém o fragmento fora da requisição que abre a página.
      url.hash = token;
      setInvite({ url: url.href, expiresAt });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }

  async function copy() {
    if (!invite) return;
    try {
      await navigator.clipboard.writeText(invite.url);
      setNotice("Link copiado.");
    } catch {
      input.current?.focus();
      input.current?.select();
      setNotice("O link está selecionado para copiar.");
    }
  }

  async function share() {
    if (!invite) return;
    try {
      await navigator.share({ title: "Cadastro de cliente", url: invite.url });
    } catch (cause) {
      if (!(cause instanceof DOMException && cause.name === "AbortError")) {
        setNotice("Use Copiar link para compartilhar.");
      }
    }
  }

  return (
    <Drawer
      open
      onClose={onClose}
      title="Link de cadastro"
      width="max-w-md"
      footer={
        invite ? (
          <>
            <button type="button" className="btn-secondary" onClick={copy}>
              <Copy className="h-4 w-4" aria-hidden="true" /> Copiar link
            </button>
            {typeof navigator.share === "function" && (
              <button type="button" className="btn-primary" onClick={share}>
                <Share2 className="h-4 w-4" aria-hidden="true" /> Compartilhar
              </button>
            )}
          </>
        ) : (
          <button type="button" className="btn-primary" onClick={generate} disabled={loading}>
            {loading ? "Gerando…" : "Gerar link"}
          </button>
        )
      }
    >
      <div className="space-y-4 text-sm">
        <p>
          Envie este link ao cliente para ele preencher o cadastro. O link vale por 24 horas
          e aceita um único envio. O cadastro aparece em Clientes, no filtro Em revisão.
        </p>
        {invite && (
          <>
            <label className="block space-y-1.5 font-medium">
              <span>Link para o cliente</span>
              <input
                ref={input}
                readOnly
                value={invite.url}
                className="h-10 w-full rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-card)] px-3"
              />
            </label>
            <p className="text-[var(--color-muted-foreground)]">
              Expira em {new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" }).format(new Date(invite.expiresAt))}.
            </p>
          </>
        )}
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert" className="text-[var(--color-danger)]">{error}</p>}
      </div>
    </Drawer>
  );
}
