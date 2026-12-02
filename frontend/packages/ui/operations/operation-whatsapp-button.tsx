'use client';

import { useEffect, useState } from 'react';
import { MessageCircle, Loader2 } from 'lucide-react';
import { customersApi, documentsApi, operationApi, type OperationDetail } from '@erp/api';
import { useAuth } from '../auth/auth-provider';
import { ConfirmDialog } from '../confirm-dialog';
import { useServiceTypeLabel } from './use-service-type-label';
import { canShareWhatsappPdf, customerWhatsappPhone, operationWhatsappMessage, whatsappPhone, whatsappUrl, whatsappWorkOrder } from './operation-whatsapp';

export function OperationWhatsAppButton({ operationId, className = 'btn-secondary', label = 'WhatsApp' }: {
  operationId: string;
  className?: string;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  return <span onClick={event => event.stopPropagation()}>
    <button type="button" className={className} aria-label="Avisar cliente pelo WhatsApp" onClick={() => setOpen(true)}>
      <MessageCircle className="h-4 w-4" /> {label}
    </button>
    {open && <WhatsAppConfirmation key={operationId} operationId={operationId} onClose={() => setOpen(false)} />}
  </span>;
}

function WhatsAppConfirmation({ operationId, onClose }: { operationId: string; onClose: () => void }) {
  const { hasRole, session } = useAuth();
  const serviceLabel = useServiceTypeLabel();
  const company = session?.organization.tradeName || session?.organization.legalName || '';
  const [operation, setOperation] = useState<OperationDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [phone, setPhone] = useState<string | null>(null);
  const [phoneDraft, setPhoneDraft] = useState('');
  const [savingPhone, setSavingPhone] = useState(false);
  const [message, setMessage] = useState('');
  const [edited, setEdited] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pdf, setPdf] = useState<File | null>(null);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfNotice, setPdfNotice] = useState<string | null>(null);
  const [method, setMethod] = useState<'text' | 'pdf'>('text');

  useEffect(() => {
    const abort = new AbortController();
    operationApi.getOperation(operationId, { signal: abort.signal }).then(value => {
      if (abort.signal.aborted) return;
      if (value.deletedAt || value.status === 'CANCELED') throw new Error('Esta operação está cancelada ou excluída. Não é possível enviar este aviso.');
      setOperation(value);
      setPhone(customerWhatsappPhone(value.customer));
      setPhoneDraft(value.customer?.phone || value.customer?.secondaryPhone || '');
      if (!value.customer) setError('Esta operação não possui cliente vinculado.');
    }).catch(cause => {
      if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : 'Não foi possível carregar o atendimento.');
    }).finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => abort.abort();
  }, [operationId]);

  useEffect(() => {
    if (operation && !edited) setMessage(operationWhatsappMessage(operation, company, serviceLabel));
  }, [operation, company, serviceLabel, edited]);

  useEffect(() => {
    if (!operation || operation.status !== 'COMPLETED' || operation.requestedDocumentType !== 'WORK_ORDER') return;
    const document = whatsappWorkOrder(operation);
    if (!document || typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') {
      setPdfNotice('O aviso será enviado somente em texto. O PDF da OS pode ser compartilhado quando estiver disponível e o navegador permitir.');
      return;
    }
    const abort = new AbortController();
    setPdfLoading(true);
    documentsApi.downloadDocument(document.id, { signal: abort.signal }).then(result => {
      if (abort.signal.aborted) return;
      const file = new File([result.blob], result.filename ?? `${document.number}.pdf`, { type: 'application/pdf' });
      if (canShareWhatsappPdf(file)) setPdf(file);
      else setPdfNotice('Este navegador permite abrir a conversa somente com texto.');
    }).catch(() => {
      if (!abort.signal.aborted) setPdfNotice('O PDF da OS não está disponível para compartilhar agora. Você pode enviar somente a mensagem.');
    }).finally(() => { if (!abort.signal.aborted) setPdfLoading(false); });
    return () => abort.abort();
  }, [operation]);

  async function savePhone() {
    const normalized = whatsappPhone(phoneDraft);
    if (!normalized) return setError('Informe um número válido com DDD. Para outro país, inclua + e o DDI.');
    if (!hasRole('OWNER') || !operation?.customer) return;
    setSavingPhone(true);
    setError(null);
    try {
      const saved = await customersApi.updateCustomer(operation.customer.id, { phone: `+${normalized}` });
      const destination = whatsappPhone(saved.phone);
      if (!destination) throw new Error('O telefone não foi salvo corretamente. Tente novamente.');
      setPhone(destination);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Não foi possível salvar o telefone.');
    } finally { setSavingPhone(false); }
  }

  async function confirm() {
    if (!operation?.customer || !phone || !message.trim() || savingPhone) throw new Error('Confirme o telefone e a mensagem antes de continuar.');
    setError(null);
    if (method === 'pdf' && pdf) {
      try {
        // O arquivo já está carregado: a chamada mantém o gesto de confirmação,
        // inclusive no Safari. O contato é escolhido no compartilhamento nativo.
        if (!canShareWhatsappPdf(pdf)) throw new Error('Compartilhamento de arquivos indisponível.');
        await navigator.share({ files: [pdf], text: message.trim(), title: `Atendimento OP-${String(operation.number).padStart(6, '0')}` });
      } catch (cause) {
        if (!(cause instanceof DOMException && cause.name === 'AbortError')) setError('Não foi possível compartilhar o PDF. Tente novamente ou selecione somente texto.');
        throw cause;
      }
    } else {
      window.open(whatsappUrl(phone, message), '_blank', 'noopener,noreferrer');
    }
  }

  return <ConfirmDialog
    open
    title="Confirmar mensagem pelo WhatsApp"
    confirmLabel={method === 'pdf' ? 'Compartilhar PDF e mensagem' : 'Abrir conversa no WhatsApp'}
    confirmDisabled={loading || savingPhone || !phone || !message.trim() || !operation?.customer}
    onClose={() => { if (!savingPhone) onClose(); }}
    onConfirm={confirm}
    description={<div className="space-y-3">
      {loading ? <p role="status">Carregando dados do atendimento…</p> : operation?.customer && <>
        <p><strong>{operation.customer.tradeName || operation.customer.name}</strong></p>
        {phone ? <p>Telefone: <strong>+{phone}</strong></p> : <section className="space-y-2 rounded-md border border-[var(--color-warning)]/30 p-3">
          <p>O cliente não possui telefone válido cadastrado para o WhatsApp.</p>
          {hasRole('OWNER') ? <>
            <label className="block text-sm">Telefone do cliente
              <input type="tel" autoComplete="tel" value={phoneDraft} onChange={event => setPhoneDraft(event.target.value)} placeholder="(81) 99999-9999" className="mt-1 h-10 w-full rounded-md border border-[var(--color-border)] bg-[var(--color-background)] px-3" />
            </label>
            <p className="text-xs">O número será salvo no cadastro do cliente. Depois, confirme a abertura da conversa.</p>
            <button type="button" className="btn-secondary" disabled={savingPhone} onClick={() => void savePhone()}>{savingPhone ? <><Loader2 className="h-4 w-4 animate-spin" /> Salvando…</> : 'Salvar telefone'}</button>
          </> : <p>Solicite ao proprietário o cadastro do telefone antes de enviar a mensagem.</p>}
        </section>}
        <label className="block text-sm">Mensagem para o cliente
          <textarea value={message} onChange={event => { setEdited(true); setMessage(event.target.value); }} rows={7} maxLength={4000} className="mt-1 w-full rounded-md border border-[var(--color-border)] bg-[var(--color-background)] p-2 text-sm" />
        </label>
        <p className="text-xs">Confira o destinatário e o texto. A conversa será aberta com a mensagem preenchida; o envio só acontece quando você confirmar no WhatsApp.</p>
        {pdfLoading && <p role="status" className="text-xs">Preparando PDF da OS…</p>}
        {pdfNotice && <p className="text-xs">{pdfNotice}</p>}
        {pdf && <fieldset className="space-y-2 text-sm">
          <legend className="font-medium">Como compartilhar?</legend>
          <label className="flex items-center gap-2"><input type="radio" name="whatsapp-method" checked={method === 'text'} onChange={() => setMethod('text')} /> Somente texto, abrindo o número acima</label>
          <label className="flex items-center gap-2"><input type="radio" name="whatsapp-method" checked={method === 'pdf'} onChange={() => setMethod('pdf')} /> Texto e PDF da OS</label>
          <p className="text-xs">Para anexar o PDF, escolha o WhatsApp e o contato acima na tela de compartilhamento. O navegador não seleciona automaticamente o destinatário.</p>
        </fieldset>}
      </>}
      {error && <p role="alert" className="text-sm text-[var(--color-danger)]">{error}</p>}
    </div>}
  />;
}
