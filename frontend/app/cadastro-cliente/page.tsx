import type { Metadata } from "next";
import { BRAND } from "../brand";
import { CustomerRegistration } from "./customer-registration";

export const metadata: Metadata = {
  title: `Cadastro de cliente | ${BRAND.shortName}`,
  description: "Envie seus dados para cadastro.",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default function CadastroClientePage() {
  return (
    <main className="mx-auto min-h-dvh max-w-[640px] px-4 py-6 sm:px-6 sm:py-12">
      <header className="mb-5 px-1 text-sm font-semibold text-[var(--color-primary)]">
        {BRAND.name}
      </header>
      <CustomerRegistration />
    </main>
  );
}
