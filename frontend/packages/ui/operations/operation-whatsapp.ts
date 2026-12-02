import type { OperationDetail, OperationDocument } from '@erp/types';

/** Números locais usam DDI 55. Outros países exigem + ou 00 para evitar ambiguidades. */
export function whatsappPhone(value: string | null | undefined): string | null {
  const raw = value?.trim();
  if (!raw || !/^[+\d\s().-]+$/.test(raw) || (raw.includes('+') && (!raw.startsWith('+') || raw.slice(1).includes('+')))) return null;
  const international = raw.startsWith('+') || raw.startsWith('00');
  let digits = raw.replace(/\D/g, '');
  if (raw.startsWith('00')) digits = digits.slice(2);
  if (!international && (digits.length === 10 || digits.length === 11)) digits = `55${digits}`;
  if (!international && !/^55\d{10,11}$/.test(digits)) return null;
  if (!/^[1-9]\d{7,14}$/.test(digits) || /^(\d)\1+$/.test(digits)) return null;
  if (digits.startsWith('55') && (!/^55[1-9]\d[2-9]\d{7,8}$/.test(digits))) return null;
  return digits;
}

export function customerWhatsappPhone(customer: OperationDetail['customer']): string | null {
  return whatsappPhone(customer?.phone) ?? whatsappPhone(customer?.secondaryPhone);
}

export function whatsappUrl(phone: string, message: string): string {
  const normalized = whatsappPhone(`+${phone}`);
  if (!normalized || !message.trim()) throw new Error('Informe um telefone válido e a mensagem.');
  return `https://wa.me/${normalized}?text=${encodeURIComponent(message.trim())}`;
}

export function operationWhatsappMessage(
  operation: OperationDetail,
  company: string,
  serviceLabel: (key: string) => string,
): string {
  const completed = operation.status === 'COMPLETED';
  const date = completed ? operation.completedAt : operation.scheduledFor;
  const address = operation.address;
  const location = address ? [
    [address.street, address.number].filter(Boolean).join(', '),
    address.complement, address.district,
    [address.city, address.state].filter(Boolean).join('/'),
  ].filter(Boolean).join(' · ') : '';
  const services = [...new Set(operation.serviceTypes?.length ? operation.serviceTypes : [operation.type])].map(serviceLabel);
  return [
    `Olá, ${operation.customer?.tradeName || operation.customer?.name || 'cliente'}!`,
    '',
    company ? `Aqui é da ${company}.` : 'Segue a informação do seu atendimento.',
    '',
    completed ? '*Atendimento concluído*' : '*Atendimento registrado*',
    `Operação: OP-${String(operation.number).padStart(6, '0')}`,
    `Serviço${services.length > 1 ? 's' : ''}: ${services.join(' e ')}`,
    date ? `${completed ? 'Conclusão' : 'Agendamento'}: ${new Date(date).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}` : completed ? '' : 'Agendamento: a combinar.',
    location ? `Local: ${location}` : '',
    operation.operator?.name ? `Técnico: ${operation.operator.name}` : '',
    operation.equipment?.name ? `Equipamento: ${operation.equipment.name}` : '',
    '',
    completed ? 'O atendimento foi finalizado. Agradecemos pela confiança! Ficamos à disposição.' : 'Por favor, confirme o recebimento e a disponibilidade para o atendimento. Ficamos à disposição!',
  ].filter((line, index, lines) => line || (index > 0 && lines[index - 1] !== '')).join('\n');
}

/** Apenas a OS finalizada; abrir a conversa não gera nem finaliza documentos. */
export function whatsappWorkOrder(operation: OperationDetail): OperationDocument | null {
  if (operation.status !== 'COMPLETED' || operation.requestedDocumentType !== 'WORK_ORDER') return null;
  return operation.documents.find(document => document.type === 'WORK_ORDER' && document.editorialStatus === 'READY') ?? null;
}

export function canShareWhatsappPdf(file: File): boolean {
  try {
    return typeof navigator.share === 'function' && typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] });
  } catch { return false; }
}
