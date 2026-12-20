"use client";

import { useEffect, useState, type FormEvent, type InputHTMLAttributes } from "react";
import { CheckCircle2, Link2Off, Loader2 } from "lucide-react";
import { ApiClientError, customersApi, type CustomerRegistrationPayload } from "@erp/api";
import { maskCnpj, maskCpf } from "@erp/utils";

type LinkState =
  | { kind: "checking" | "unavailable" | "error" | "sent" }
  | { kind: "ready"; token: string };

const STATES = "AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO".split(" ");
const inputClass =
  "h-11 w-full rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-background)] px-3 text-base outline-none focus:border-[var(--color-primary)] focus:ring-1 focus:ring-[var(--color-primary)] sm:text-sm";

export function CustomerRegistration() {
  const [link, setLink] = useState<LinkState>({ kind: "checking" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let controller: AbortController;
    function checkLink() {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      const token = window.location.hash.slice(1);
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
        setLink({ kind: "unavailable" });
        return;
      }
      setLink({ kind: "checking" });
      void customersApi.validateRegistrationInvite(token, signal).then(
        () => {
          if (!signal.aborted) setLink({ kind: "ready", token });
        },
        (error: unknown) => {
          if (!signal.aborted) {
            setLink({ kind: isUnavailable(error) ? "unavailable" : "error" });
          }
        },
      );
    }
    checkLink();
    window.addEventListener("hashchange", checkLink);
    return () => {
      controller.abort();
      window.removeEventListener("hashchange", checkLink);
    };
  }, [attempt]);

  return (
    <div className="rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-card)] shadow-[var(--shadow-card)]">
      {link.kind === "ready" ? (
        <RegistrationForm key={link.token} token={link.token} onFinished={(kind) => setLink({ kind })} />
      ) : (
        <div className="space-y-3 p-6 sm:p-8" aria-live="polite">
          {link.kind === "checking" && (
            <p className="flex items-center gap-2 text-sm">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Verificando o link…
            </p>
          )}
          {link.kind === "unavailable" && (
            <>
              <Link2Off className="h-6 w-6 text-[var(--color-muted-foreground)]" aria-hidden="true" />
              <h1 className="text-section-title">Link indisponível</h1>
              <p className="text-sm text-[var(--color-muted-foreground)]">
                Este link pode ter expirado ou já ter sido usado. Se precisar preencher o cadastro, solicite um novo link à empresa.
              </p>
            </>
          )}
          {link.kind === "error" && (
            <>
              <h1 className="text-section-title">Não foi possível abrir o cadastro</h1>
              <p className="text-sm text-[var(--color-muted-foreground)]">Aguarde um instante e tente novamente.</p>
              <button type="button" className="btn-secondary" onClick={() => setAttempt((value) => value + 1)}>
                Tentar novamente
              </button>
            </>
          )}
          {link.kind === "sent" && (
            <>
              <CheckCircle2 className="h-7 w-7 text-[var(--color-success)]" aria-hidden="true" />
              <h1 className="text-section-title">Cadastro enviado</h1>
              <p className="text-sm text-[var(--color-muted-foreground)]">A empresa recebeu seus dados para revisão.</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function isUnavailable(error: unknown): boolean {
  return error instanceof ApiClientError && error.code === "CUSTOMER_REGISTRATION_LINK_UNAVAILABLE";
}

function RegistrationForm({
  token,
  onFinished,
}: {
  token: string;
  onFinished: (kind: "sent" | "unavailable") => void;
}) {
  const [type, setType] = useState<CustomerRegistrationPayload["type"]>("PERSON");
  const [document, setDocument] = useState("");
  const [includeAddress, setIncludeAddress] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const company = type === "COMPANY";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const data = new FormData(event.currentTarget);
    const value = (key: string) => String(data.get(key) ?? "").trim();
    const phone = value("phone");
    const email = value("email");
    if (!phone && !email) {
      setError("Informe um e-mail ou telefone para contato.");
      return;
    }
    if (document && document.replace(/\D/g, "").length !== (company ? 14 : 11)) {
      setError(`Confira o ${company ? "CNPJ" : "CPF"} informado.`);
      return;
    }
    if (phone && !/^\+?[0-9 ()-]{8,30}$/.test(phone)) {
      setError("Confira o telefone informado.");
      return;
    }
    if (includeAddress && value("zipCode") && !/^\d{5}-?\d{3}$/.test(value("zipCode"))) {
      setError("Confira o CEP informado.");
      return;
    }

    const customer: CustomerRegistrationPayload = {
      type,
      name: value("name"),
      tradeName: company ? value("tradeName") || undefined : undefined,
      cpf: company ? undefined : document || undefined,
      cnpj: company ? document || undefined : undefined,
      email: email || undefined,
      phone: phone || undefined,
      address: includeAddress
        ? {
            zipCode: value("zipCode") || undefined,
            street: value("street"),
            number: value("number"),
            complement: value("complement") || undefined,
            referencePoint: value("referencePoint") || undefined,
            district: value("district"),
            city: value("city"),
            state: value("state"),
          }
        : undefined,
    };

    setError(null);
    setSaving(true);
    try {
      await customersApi.submitRegistration(token, customer);
      onFinished("sent");
    } catch (cause) {
      if (isUnavailable(cause)) {
        onFinished("unavailable");
      } else if (cause instanceof ApiClientError && cause.code === "CUSTOMER_CONFLICT") {
        setError(cause.message);
      } else if (cause instanceof ApiClientError && cause.status === 400) {
        setError("Confira os dados informados e tente novamente.");
      } else if (cause instanceof ApiClientError && cause.status === 429) {
        setError("Muitas tentativas. Aguarde um minuto e tente novamente.");
      } else {
        setError("O envio não foi confirmado. Verifique sua conexão e tente novamente.");
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <div className="border-b border-[var(--color-border)] px-5 py-6 sm:px-8">
        <h1 className="text-2xl font-semibold tracking-tight sm:text-[28px]">Cadastro de cliente</h1>
        <p className="mt-1.5 text-sm text-[var(--color-muted-foreground)]">
          Preencha seus dados para que a empresa possa revisar seu cadastro.
        </p>
      </div>
      <fieldset disabled={saving} className="space-y-5 px-5 py-6 sm:px-8">
        <label className="block space-y-1.5 text-sm font-medium">
          <span>Tipo de cadastro</span>
          <select
            value={type}
            onChange={(event) => {
              setType(event.target.value === "COMPANY" ? "COMPANY" : "PERSON");
              setDocument("");
            }}
            className={inputClass}
          >
            <option value="PERSON">Pessoa física</option>
            <option value="COMPANY">Empresa</option>
          </select>
        </label>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <Field
              label={company ? "Razão social" : "Nome completo"}
              name="name"
              autoComplete={company ? "organization" : "name"}
              required
              minLength={2}
              maxLength={180}
            />
          </div>
          <Field
            label={company ? "CNPJ (opcional)" : "CPF (opcional)"}
            inputMode="numeric"
            value={document}
            onChange={(event) => setDocument((company ? maskCnpj : maskCpf)(event.target.value))}
          />
          {company && <Field label="Nome fantasia (opcional)" name="tradeName" maxLength={180} />}
        </div>

        <div className="space-y-3 border-t border-[var(--color-border)] pt-5">
          <div>
            <h2 className="font-semibold">Contato</h2>
            <p className="text-sm text-[var(--color-muted-foreground)]">Informe pelo menos um meio de contato.</p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Telefone ou WhatsApp" name="phone" type="tel" autoComplete="tel" maxLength={30} />
            <Field label="E-mail" name="email" type="email" autoComplete="email" maxLength={254} />
          </div>
        </div>

        <div className="space-y-4 border-t border-[var(--color-border)] pt-5">
          <label className="inline-flex min-h-8 items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              checked={includeAddress}
              onChange={(event) => setIncludeAddress(event.target.checked)}
              className="h-4 w-4 accent-[var(--color-primary)]"
            />
            Adicionar endereço (opcional)
          </label>
          <fieldset disabled={!includeAddress} hidden={!includeAddress} aria-label="Endereço">
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
              <Field label="CEP (opcional)" name="zipCode" inputMode="numeric" autoComplete="postal-code" maxLength={9} />
              <label className="block space-y-1.5 text-sm font-medium">
                <span>Estado</span>
                <select name="state" required defaultValue="" className={inputClass}>
                  <option value="" disabled>Selecione a UF</option>
                  {STATES.map((state) => <option key={state}>{state}</option>)}
                </select>
              </label>
              <div className="col-span-2 sm:col-span-1">
                <Field label="Cidade" name="city" autoComplete="address-level2" required minLength={2} maxLength={100} />
              </div>
              <div className="col-span-2">
                <Field label="Rua ou avenida" name="street" autoComplete="address-line1" required minLength={2} maxLength={180} />
              </div>
              <Field label="Número" name="number" placeholder="S/N" required maxLength={20} />
              <Field label="Bairro" name="district" autoComplete="address-level3" required minLength={2} maxLength={100} />
              <div className="col-span-2">
                <Field label="Complemento (opcional)" name="complement" autoComplete="address-line2" maxLength={120} />
              </div>
              <div className="col-span-2 sm:col-span-3">
                <Field label="Ponto de referência (opcional)" name="referencePoint" maxLength={180} />
              </div>
            </div>
          </fieldset>
        </div>
      </fieldset>
      <div className="space-y-3 border-t border-[var(--color-border)] px-5 py-5 sm:px-8">
        {error && <p role="alert" className="text-sm text-[var(--color-danger)]">{error}</p>}
        <button type="submit" className="btn-primary min-h-11 w-full justify-center sm:w-auto" disabled={saving}>
          {saving ? "Enviando…" : "Enviar cadastro"}
        </button>
      </div>
    </form>
  );
}

function Field({ label, ...props }: InputHTMLAttributes<HTMLInputElement> & { label: string }) {
  return (
    <label className="block min-w-0 space-y-1.5 text-sm font-medium">
      <span>{label}</span>
      <input className={inputClass} {...props} />
    </label>
  );
}
