import type { DocumentDownloadResult } from "@erp/api";

/** Converte o blob autenticado do backend em um File nomeado (exigido pelo Web Share). */
export function pdfFile(result: DocumentDownloadResult, fallbackName: string): File {
  return new File([result.blob], result.filename ?? `${fallbackName}.pdf`, { type: "application/pdf" });
}

/** Dispara o download local do arquivo. */
export function downloadFile(file: File) {
  const url = URL.createObjectURL(file);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = file.name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * Abre o share sheet nativo (WhatsApp, e-mail…) com o PDF.
 * Retorna "downloaded" quando o navegador não compartilha arquivos e o PDF foi
 * baixado como alternativa, e "canceled" quando o usuário fecha o share sheet.
 */
export async function sharePdf(file: File, title: string, text: string): Promise<"shared" | "downloaded" | "canceled"> {
  const nav = navigator as Navigator & { canShare?: (data: ShareData) => boolean };
  if (typeof nav.share === "function" && (!nav.canShare || nav.canShare({ files: [file] }))) {
    try {
      await nav.share({ files: [file], title, text });
      return "shared";
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === "AbortError") return "canceled";
      throw cause;
    }
  }
  downloadFile(file);
  return "downloaded";
}

export const SHARE_FALLBACK_MESSAGE =
  "Este navegador não abre o compartilhamento nativo; o PDF foi baixado para compartilhar manualmente.";
