import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { AssignmentEventType, AssignmentStatus, DocumentHandoffOrigin, DocumentRevisionAction, DocumentTemplateType, type Equipment, EquipmentStatus, EquipmentType, FinancialEntryStatus, MaintenanceReminderStatus, OperationStatus, Prisma, Role, TechnicalCatalogType } from '@prisma/client';
import type { OperationType } from '../../shared/constants/service-types.constants';
import { randomUUID } from 'node:crypto';
import {
  STORAGE_PROVIDER_TOKEN,
  type StorageProviderContract,
} from '../../infra/storage/storage-provider.type';
import { ERROR_CODES } from '../../shared/constants/error-codes.constants';
import { CUSTOMER_SIGNATURE_REQUIRED_DOCUMENT_TYPES, DOCUMENT_ONLY_DOCUMENT_TYPES, OPERATOR_DIRECT_COMPLETION_DOCUMENT_TYPES, SKIP_AUTO_WORK_ORDER_DOCUMENT_TYPES } from '../../shared/constants/document-engine.constants';
import { PMOC_MIN_PROCEDURE_IMAGES } from '../../shared/constants/pmoc.constants';
import { ServiceTypesService } from '../service-types/service-types.service';
import {
  MAX_OPERATION_PHOTOS,
  MAX_OPERATION_SIGNATURE_SIZE_BYTES,
  OPERATION_AUDIT_ACTIONS,
  OPERATION_PHOTO_RESOURCE,
  OPERATION_RESOURCE,
  OPERATION_SIGNATURE_MIME_TYPES,
} from '../../shared/constants/operations.constants';
import { reserveDocumentNumber } from '../../shared/utils/document-number.util';
import { ApplicationException } from '../../shared/exceptions/application.exception';
import type { AuthenticatedUser } from '../../shared/types/authenticated-user.type';
import { buildPaginatedResponse } from '../../shared/types/pagination.types';
import { LifecyclePublisher } from '../asset-lifecycle/lifecycle-publisher.service';
import { AssignmentsService } from '../assignments/assignments.service';
import { FinancialService } from '../financial/financial.service';
import { InventoryService } from '../inventory/inventory.service';
import { PrismaService } from '../database/prisma.service';
import { MaintenancePlanningService } from '../maintenance-planning/maintenance-planning.service';
import { MaintenanceRemindersService } from '../maintenance-reminders/maintenance-reminders.service';
import { OperationAccessService, operationDeletedError } from '../operation-access/operation-access.service';
import type {
  CreateOperationDto,
  CreateOperationFieldEquipmentsDto,
  ListOperationsQueryDto,
  OperationChecklistItemDto,
  OperationFieldEquipmentDto,
  OperationPhotoInputDto,
  OperationStatsQueryDto,
  UpdateOperationDto,
} from './dto/operation.dto';
import { decodeOperationPhoto } from './operation-media.utils';

/** O que a exclusão lógica estornou — a restauração desfaz exatamente isto. */
type OperationDeletionSnapshot = {
  version: 1;
  previousStatus: OperationStatus;
  parts: string[];
  financialEntries: Array<{ id: string; previousStatus: FinancialEntryStatus }>;
  commissionPayments: Array<{ paymentId: string; previousAmount: string; amount: string | null }>;
  assignments: Array<{ id: string; status: AssignmentStatus; operatorVisible: boolean }>;
  reminder: { id: string; status: MaintenanceReminderStatus } | null;
  documents: string[];
};

function parseDeletionSnapshot(value: Prisma.JsonValue | null): OperationDeletionSnapshot {
  const raw = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Partial<OperationDeletionSnapshot>;
  return {
    version: 1,
    previousStatus: raw.previousStatus ?? OperationStatus.COMPLETED,
    parts: Array.isArray(raw.parts) ? raw.parts : [],
    financialEntries: Array.isArray(raw.financialEntries) ? raw.financialEntries : [],
    commissionPayments: Array.isArray(raw.commissionPayments) ? raw.commissionPayments : [],
    assignments: Array.isArray(raw.assignments) ? raw.assignments : [],
    reminder: raw.reminder ?? null,
    documents: Array.isArray(raw.documents) ? raw.documents : [],
  };
}

export interface OperationAuditContext {
  requestId: string;
  ip: string | null;
  userAgent: string | null;
}

export type OperationCreationTransactionHook = (
  tx: Prisma.TransactionClient,
  operationId: string,
) => Promise<void>;

const OPERATION_INCLUDE = {
  customer: { select: { id: true, name: true, tradeName: true, phone: true, secondaryPhone: true } },
  address: true,
  equipment: {
    select: {
      id: true,
      name: true,
      tag: true,
      type: true,
      sector: true,
      manufacturer: true,
      model: true,
      capacity: true,
    },
  },
  operator: { select: { id: true, name: true } },
  photos: {
    orderBy: { createdAt: 'asc' as const },
    select: {
      id: true,
      caption: true,
      mimeType: true,
      fileSize: true,
      createdAt: true,
      createdBy: { select: { id: true, name: true, role: true } },
    },
  },
  maintenanceChecklistItems: {
    orderBy: [{ maintenanceType: 'asc' as const }, { position: 'asc' as const }],
    include: { equipment: { select: { id: true, name: true, tag: true } } },
  },
  inspectedEquipments: {
    orderBy: { position: 'asc' as const },
    include: {
      equipment: {
        select: {
          id: true,
          name: true,
          type: true,
          sector: true,
          manufacturer: true,
          model: true,
          capacity: true,
        },
      },
    },
  },
  documents: { where: { deletedAt: null }, orderBy: { createdAt: 'asc' as const } },
  maintenanceExecution: {
    include: {
      pmocExecutionRequest: {
        select: { id: true, executionNumber: true, executionYear: true, status: true, origin: true },
      },
      plan: {
        include: {
          pmocPlan: {
            select: {
              id: true,
              number: true,
              periodicity: true,
              generationMode: true,
              serviceTypes: true,
              responsibleTechnician: true,
              contractNumber: true,
              artNumber: true,
              equipments: {
                select: { equipment: { select: { id: true, name: true, tag: true } } },
              },
            },
          },
        },
      },
    },
  },
  rvtExecution: {
    select: {
      id: true,
      rvtPlanId: true,
      executionNumber: true,
      status: true,
      rvtPlan: {
        select: {
          responsibleTechnician: {
            select: {
              institutionalSignature: {
                select: { id: true, name: true, title: true, professionalCouncil: true, registrationNumber: true },
              },
            },
          },
        },
      },
    },
  },
  assignments: {
    orderBy: [{ isPrimary: 'desc' as const }, { assignedAt: 'asc' as const }],
    select: { id: true, assignedBy: true, assignedTo: true, isPrimary: true, status: true, assignee: { select: { id: true, name: true, role: true } } },
  },
  cancellations: {
    orderBy: { requestedAt: 'desc' as const },
    take: 1,
    select: {
      id: true,
      operationId: true,
      assignmentId: true,
      status: true,
      reason: true,
      customerSignerName: true,
      customerSignerRole: true,
      customerSignedAt: true,
      requestedAt: true,
      resolvedAt: true,
      rescheduledFor: true,
      resolutionNotes: true,
      createdAt: true,
      updatedAt: true,
      requestedBy: { select: { id: true, name: true, role: true } },
      resolvedBy: { select: { id: true, name: true, role: true } },
      technicalSignature: { select: { id: true, name: true, title: true, profession: true, professionalCouncil: true, registrationNumber: true, department: true, active: true, isDefault: true } },
      photos: { orderBy: { createdAt: 'asc' as const }, select: { id: true, caption: true, mimeType: true, fileSize: true, createdAt: true, createdBy: { select: { id: true, name: true, role: true } } } },
    },
  },
  sourceSale: { select: { id: true, number: true, status: true, soldAt: true, warrantyDays: true, warrantyStartsAt: true, warrantyEndsAt: true, total: true } },
} satisfies Prisma.OperationInclude;

const OPERATION_LIST_INCLUDE = {
  customer: { select: { id: true, name: true } },
  equipment: { select: { id: true, name: true } },
  operator: { select: { id: true, name: true } },
  documents: { where: { deletedAt: null }, orderBy: { createdAt: 'asc' as const } },
  _count: { select: { photos: true, documents: true } },
  cancellations: { orderBy: { requestedAt: 'desc' as const }, take: 1, select: { id: true, status: true, reason: true, requestedAt: true, rescheduledFor: true } },
} satisfies Prisma.OperationInclude;

type DecodedPhoto = { buffer: Buffer; mimeType: string; ext: string; caption: string | null };
type OperationAssignment = {
  operatorId: string;
  delegated: boolean;
  ignoredOperatorId?: string;
};
const OPERATION_CORE_EDIT_FIELDS = new Set<keyof UpdateOperationDto>([
  'customerId',
  'addressId',
  'equipmentId',
  'type',
  'serviceTypes',
  'status',
  'scheduledFor',
  'checklist',
  'observations',
  'reportedIssue',
  'serviceDescription',
  'serviceValue',
  'maintenanceReminderIntervalMonths',
  'inspectedEquipments',
  'auxiliaryOperatorIds',
]);
const OPERATION_MANAGEMENT_EDIT_FIELDS = new Set<keyof UpdateOperationDto>([
  'customerId',
  'addressId',
  'equipmentId',
  'type',
  'scheduledFor',
  'serviceValue',
  'maintenanceReminderIntervalMonths',
]);
type FieldEquipmentRecord = Pick<Equipment, 'id' | 'sector' | 'manufacturer' | 'model' | 'capacity' | 'tag' | 'serialNumber' | 'type'>;

type InspectedEquipmentSnapshot = {
  equipmentId: string;
  position: number;
  sector: string;
  brandSnapshot: string | null;
  modelSnapshot: string | null;
  capacitySnapshot: string | null;
  tagSnapshot: string | null;
  serialSnapshot: string | null;
  systemTypeSnapshot: string | null;
  currentSituationSnapshot: string | null;
};

@Injectable()
export class OperationsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE_PROVIDER_TOKEN) private readonly storage: StorageProviderContract,
    private readonly lifecycle: LifecyclePublisher,
    private readonly maintenance: MaintenancePlanningService,
    private readonly reminders: MaintenanceRemindersService,
    private readonly assignments: AssignmentsService,
    private readonly access: OperationAccessService,
    private readonly financial: FinancialService,
    private readonly serviceTypes: ServiceTypesService,
    @Optional() private readonly inventory?: InventoryService,
  ) {}

  async list(query: ListOperationsQueryDto, actor: AuthenticatedUser): Promise<unknown> {
    const filters: Prisma.OperationWhereInput[] = [];
    if (query.equipmentId) filters.push({ OR: [{ equipmentId: query.equipmentId }, { inspectedEquipments: { some: { equipmentId: query.equipmentId } } }] });
    if (query.status === 'CANCELED') filters.push({ OR: [{ status: 'CANCELED' }, { cancellations: { some: { status: 'REQUESTED' } } }] });
    const onlyDeleted = query.deleted === true && actor.role === Role.OWNER;
    const where: Prisma.OperationWhereInput = {
      ...this.access.operationScope(actor),
      deletedAt: onlyDeleted ? { not: null } : null,
      // Recibo/RVT são apenas relatórios — não poluem a lista de Operações da
      // gestão. Mas o operador precisa ver os próprios RVTs (na tela de
      // Documentos do app), então a exclusão não se aplica ao papel OPERATOR.
      ...(actor.role === Role.OPERATOR
        ? {}
        : { requestedDocumentType: { notIn: [...DOCUMENT_ONLY_DOCUMENT_TYPES] as DocumentTemplateType[] } }),
      ...(query.customerId ? { customerId: query.customerId } : {}),
      // Filtro por equipamento inclui o equipamento principal E os inspecionados,
      // para o histórico de operações do equipamento ser completo.
      ...(query.operatorId ? { operatorId: query.operatorId } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.status && query.status !== 'CANCELED' ? { status: query.status } : {}),
      ...(filters.length ? { AND: filters } : {}),
      ...(query.search
        ? {
            OR: [
              { customer: { name: { contains: query.search, mode: 'insensitive' } } },
              { equipment: { name: { contains: query.search, mode: 'insensitive' } } },
              { operator: { name: { contains: query.search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.operation.findMany({
        where,
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        orderBy: { createdAt: 'desc' },
        include: OPERATION_LIST_INCLUDE,
      }),
      this.prisma.operation.count({ where }),
    ]);
    return buildPaginatedResponse(items, total, query.page, query.limit);
  }

  async stats(
    query: OperationStatsQueryDto,
    actor: AuthenticatedUser,
  ): Promise<Record<string, unknown>> {
    const where: Prisma.OperationWhereInput = {
      ...this.access.operationScope(actor),
      deletedAt: null,
      requestedDocumentType: { notIn: [...DOCUMENT_ONLY_DOCUMENT_TYPES] as DocumentTemplateType[] },
      ...(query.customerId ? { customerId: query.customerId } : {}),
    };
    const [total, draft, pending, inProgress, review, completed, canceled] = await this.prisma.$transaction([
      this.prisma.operation.count({ where }),
      this.prisma.operation.count({ where: { ...where, status: 'DRAFT' } }),
      this.prisma.operation.count({ where: { ...where, status: 'PENDING' } }),
      this.prisma.operation.count({ where: { ...where, status: 'IN_PROGRESS' } }),
      this.prisma.operation.count({ where: { ...where, status: 'REVIEW' } }),
      this.prisma.operation.count({ where: { ...where, status: 'COMPLETED' } }),
      this.prisma.operation.count({ where: { ...where, OR: [{ status: 'CANCELED' }, { cancellations: { some: { status: 'REQUESTED' } } }] } }),
    ]);
    return {
      total,
      byStatus: {
        DRAFT: draft,
        PENDING: pending,
        IN_PROGRESS: inProgress,
        REVIEW: review,
        COMPLETED: completed,
        CANCELED: canceled,
      },
    };
  }

  async get(id: string, actor: AuthenticatedUser, context: OperationAuditContext): Promise<unknown> {
    await this.access.assertOperationAccess(actor, id, {
      resource: OPERATION_RESOURCE,
      resourceId: id,
      context,
    });
    const operation = await this.operationOrThrow(id);
    return operation;
  }

  async create(
    dto: CreateOperationDto,
    actor: AuthenticatedUser,
    context: OperationAuditContext,
    transactionHook?: OperationCreationTransactionHook,
  ): Promise<unknown> {
    const requestedDocumentType = dto.documentType ?? DocumentTemplateType.WORK_ORDER;
    // Recibo é apenas relatório: sem atendimento (Assignment) e oculto das
    // visões operacionais. O RVT mantém seu atendimento, mas nenhum dos dois
    // cria a OS (WORK_ORDER) automaticamente.
    const isDocumentOnly = DOCUMENT_ONLY_DOCUMENT_TYPES.includes(
      requestedDocumentType as (typeof DOCUMENT_ONLY_DOCUMENT_TYPES)[number],
    );
    const skipAutoWorkOrder = SKIP_AUTO_WORK_ORDER_DOCUMENT_TYPES.includes(
      requestedDocumentType as (typeof SKIP_AUTO_WORK_ORDER_DOCUMENT_TYPES)[number],
    );
    if (
      actor.role === Role.OPERATOR &&
      !OPERATOR_DIRECT_COMPLETION_DOCUMENT_TYPES.includes(
        requestedDocumentType as (typeof OPERATOR_DIRECT_COMPLETION_DOCUMENT_TYPES)[number],
      )
    ) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_OPERATOR_DOCUMENT_TYPE_FORBIDDEN,
        'O operador pode iniciar somente Ordem de Serviço ou Relatório de Visita Técnica',
        HttpStatus.FORBIDDEN,
        { allowedTypes: [...OPERATOR_DIRECT_COMPLETION_DOCUMENT_TYPES] },
      );
    }
    if (actor.role === Role.OPERATOR && dto.status && dto.status !== 'DRAFT') {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_INVALID_TRANSITION,
        'Um atendimento iniciado pelo operador deve começar como rascunho',
        HttpStatus.CONFLICT,
      );
    }
    if (actor.role === Role.OPERATOR && dto.serviceValue !== undefined) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_SERVICE_VALUE_FORBIDDEN,
        'Somente a gestão pode definir o valor operacional do serviço',
        HttpStatus.FORBIDDEN,
      );
    }
    if (
      dto.maintenanceReminderIntervalMonths !== undefined &&
      actor.role !== Role.OWNER &&
      actor.role !== Role.MANAGER
    ) {
      throw new ApplicationException(
        ERROR_CODES.FORBIDDEN,
        'Somente OWNER e MANAGER podem definir o período do lembrete',
        HttpStatus.FORBIDDEN,
      );
    }
    await this.assertReminderIntervalAllowed(
      dto.type,
      requestedDocumentType,
      dto.maintenanceReminderIntervalMonths,
    );
    await this.serviceTypes.assertValidTypeKeys([dto.type, ...(dto.serviceTypes ?? [])]);
    await this.validateRelations(dto.customerId, dto.addressId, dto.equipmentId);
    this.validateReferencePeriod(dto.referenceMonth, dto.referenceYear);
    const inspectedEquipments = await this.resolveInspectedEquipments(
      dto.customerId,
      dto.inspectedEquipments,
    );
    const drafts = dto.newEquipments ?? [];
    for (const draft of drafts) {
      if (!draft.manufacturer?.trim() || !draft.model?.trim() || !draft.capacity?.trim()) {
        throw new ApplicationException(ERROR_CODES.OPERATION_EQUIPMENT_INVALID, 'Informe marca, modelo e capacidade de cada novo equipamento', HttpStatus.BAD_REQUEST);
      }
    }

    if (drafts.length > 0 && !OPERATOR_DIRECT_COMPLETION_DOCUMENT_TYPES.includes(requestedDocumentType as (typeof OPERATOR_DIRECT_COMPLETION_DOCUMENT_TYPES)[number])) {
      throw new ApplicationException(ERROR_CODES.OPERATION_EQUIPMENT_INVALID, 'O cadastro em campo está disponível para OS e RVT', HttpStatus.BAD_REQUEST);
    }
    if (drafts.length > 0 && inspectedEquipments.length + drafts.length > 20) {
      throw new ApplicationException(ERROR_CODES.OPERATION_EQUIPMENT_INVALID, 'Selecione ou cadastre no máximo 20 equipamentos', HttpStatus.BAD_REQUEST);
    }
    await this.validateChecklistEquipments(dto.customerId, dto.maintenanceChecklist);
    const photos = (dto.photos ?? []).map((p) => this.decodePhoto(p));
    if (photos.length > MAX_OPERATION_PHOTOS) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_PHOTO_INVALID,
        `São permitidas no máximo ${MAX_OPERATION_PHOTOS} fotos`,
        HttpStatus.BAD_REQUEST,
      );
    }
    const assignment = await this.resolveOperatorAssignment(dto.operatorId, actor);
    const sourceSale = dto.sourceSaleId
      ? await this.prisma.sale.findFirst({ where: { id: dto.sourceSaleId, customerId: dto.customerId, status: 'COMPLETED' } })
      : null;
    if (dto.sourceSaleId && !sourceSale) {
      throw new ApplicationException(
        ERROR_CODES.SALE_INVALID_RELATIONSHIP,
        'A venda concluída não pertence ao cliente selecionado',
        HttpStatus.CONFLICT,
      );
    }
    const signatureData = this.normalizeSignatureData(dto.signatureData);
    if (
      actor.role === Role.OPERATOR &&
      CUSTOMER_SIGNATURE_REQUIRED_DOCUMENT_TYPES.includes(
        requestedDocumentType as (typeof CUSTOMER_SIGNATURE_REQUIRED_DOCUMENT_TYPES)[number],
      ) &&
      (!signatureData || !dto.customerSignerName?.trim())
    ) {
      throw new ApplicationException(
        ERROR_CODES.DOCUMENT_CUSTOMER_SIGNATURE_REQUIRED,
        'A assinatura e o nome do cliente/responsável são obrigatórios',
        HttpStatus.BAD_REQUEST,
      );
    }

    // Operation + auto Work Order draft are created atomically. The OS number is
    // derived from the operation sequential number.
    const operationId = await this.prisma.$transaction(async (tx) => {
      const createdEquipments = drafts.length ? await this.createFieldEquipmentsTx(tx, dto.customerId, dto.addressId ?? null, drafts, actor, context) : [];
      const allInspectedEquipments: InspectedEquipmentSnapshot[] = [...inspectedEquipments, ...createdEquipments.map((item, index) => ({
        equipmentId: item.id, sector: item.sector || 'Local do atendimento',
        position: inspectedEquipments.length + index,
        brandSnapshot: item.manufacturer, modelSnapshot: item.model, capacitySnapshot: item.capacity,
        tagSnapshot: item.tag, serialSnapshot: item.serialNumber, systemTypeSnapshot: null, currentSituationSnapshot: null,
      }))];
      const operation = await tx.operation.create({
        data: {
          customerId: dto.customerId,
          sourceSaleId: sourceSale?.id ?? null,
          addressId: dto.addressId ?? null,
          equipmentId: dto.equipmentId ?? createdEquipments[0]?.id ?? null,
          operatorId: assignment.operatorId,
          type: dto.type,
          requestedDocumentType: dto.documentType ?? DocumentTemplateType.WORK_ORDER,
          serviceTypes: this.operationTypes(dto.type, dto.serviceTypes),
          status: dto.status ?? 'DRAFT',
          scheduledFor: dto.scheduledFor ? new Date(dto.scheduledFor) : null,
          startedAt: dto.startedAt ? new Date(dto.startedAt) : null,
          completedAt: dto.completedAt ? new Date(dto.completedAt) : null,
          checklist: this.normalizeChecklist(dto.checklist),
          observations: dto.observations ?? null,
          reportedIssue: dto.reportedIssue ?? null,
          serviceDescription: dto.serviceDescription ?? null,
          serviceValue: dto.serviceValue ?? null,
          maintenanceReminderIntervalMonths: dto.maintenanceReminderIntervalMonths ?? null,
          receiptNumber: dto.receiptNumber ?? null,
          receiptIssuedAt: dto.receiptIssuedAt ? new Date(dto.receiptIssuedAt) : null,
          receiptAmount: dto.receiptAmount ?? null,
          receiptAmountInWords: dto.receiptAmountInWords ?? null,
          receiptService: dto.receiptService ?? null,
          receiptDescription: dto.receiptDescription ?? null,
          receiptWarrantyDays: dto.receiptWarrantyDays ?? null,
          receiptDeclaration: dto.receiptDeclaration ?? null,
          technicalDiagnosis: dto.technicalDiagnosis ?? null,
          technicalRecommendations: dto.technicalRecommendations ?? null,
          technicalOpinionObjective: dto.technicalOpinionObjective ?? null,
          technicalOpinionObjectiveItems: dto.technicalOpinionObjectiveItems ?? [],
          technicalOpinionConditions: dto.technicalOpinionConditions ?? null,
          technicalOpinionAnalysis: dto.technicalOpinionAnalysis ?? null,
          technicalOpinionConclusion: dto.technicalOpinionConclusion ?? null,
          technicalOpinionConclusionItems: dto.technicalOpinionConclusionItems ?? [],
          technicalOpinionRecommendations: dto.technicalOpinionRecommendations ?? null,
          technicalOpinionResponsible: dto.technicalOpinionResponsible ?? null,
          technicalOpinionCrea: dto.technicalOpinionCrea ?? null,
          referenceMonth: dto.referenceMonth ?? null,
          referenceYear: dto.referenceYear ?? null,
          maintenanceType: dto.maintenanceType ?? null,
          maintenanceChecklistItems: {
            create: (dto.maintenanceChecklist ?? []).map((item, position) => ({
              maintenanceType: item.maintenanceType,
              description: item.description,
              executed: item.executed,
              result: item.result ?? (item.executed ? 'YES' : 'NO'),
              equipmentId: item.equipmentId ?? null,
              pmocUnit: item.pmocUnit ?? null,
              observations: item.observations ?? null,
              position,
            })),
          },
          inspectedEquipments: { create: allInspectedEquipments },
          signatureData,
          customerSignerName: signatureData ? (dto.customerSignerName ?? null) : null,
          customerSignerRole: signatureData ? (dto.customerSignerRole ?? null) : null,
          signedAt: signatureData ? (dto.signedAt ? new Date(dto.signedAt) : new Date()) : null,
        },
      });
      await this.completeMissingEquipmentProfilesTx(
        tx,
        operation.id,
        dto.inspectedEquipments,
        actor,
        context,
      );
      if (sourceSale) {
        await tx.saleHistory.create({
          data: {
            saleId: sourceSale.id,
            actorId: actor.id,
            action: 'RECEIPT_LINKED',
            metadata: { operationId: operation.id, operationNumber: operation.number },
          },
        });
      }
      // A OS (documento WORK_ORDER) nunca é criada junto com Recibo ou RVT — pode
      // ser gerada depois, manualmente, a partir do relatório.
      if (!skipAutoWorkOrder) {
        await tx.operationDocument.create({
          data: {
            operationId: operation.id,
            type: DocumentTemplateType.WORK_ORDER,
            number: await reserveDocumentNumber(tx, DocumentTemplateType.WORK_ORDER),
            status: 'DRAFT',
          },
        });
      }
      if (dto.documentType && dto.documentType !== DocumentTemplateType.WORK_ORDER) {
        await tx.operationDocument.create({
          data: {
            operationId: operation.id,
            type: dto.documentType,
            number: await reserveDocumentNumber(
              tx,
              dto.documentType,
              dto.documentType === DocumentTemplateType.RECEIPT ? dto.receiptNumber : null,
            ),
            status: 'DRAFT',
          },
        });
      }
      await tx.auditLog.create({
        data: this.audit(
          OPERATION_AUDIT_ACTIONS.OPERATION_CREATED,
          OPERATION_RESOURCE,
          actor,
          context,
          {
            operationId: operation.id,
            number: operation.number,
            customerId: operation.customerId,
            createdBy: actor.id,
            operatorId: operation.operatorId,
            requestedDocumentType: operation.requestedDocumentType,
            delegated: assignment.delegated,
            ignoredOperatorId: assignment.ignoredOperatorId ?? null,
          },
        ),
      });
      if (assignment.delegated) {
        await tx.auditLog.create({
          data: this.audit(
            OPERATION_AUDIT_ACTIONS.OPERATION_DELEGATED,
            OPERATION_RESOURCE,
            actor,
            context,
            {
              operationId: operation.id,
              number: operation.number,
              customerId: operation.customerId,
              createdBy: actor.id,
              operatorId: operation.operatorId,
              delegatedUserId: operation.operatorId,
            },
          ),
        });
      }
      // Relatórios document-only (Recibo/RVT) não geram atendimento nem lembrete:
      // não têm operador executor e ficam fora do fluxo operacional.
      if (!isDocumentOnly) {
        await this.assignments.createForOperationTx(
          tx,
          {
            operationId: operation.id,
            assignedBy: actor.id,
            assignedTo: operation.operatorId,
            notes: dto.observations ?? null,
            isPrimary: true,
          },
          actor.id,
          context,
        );
        // Técnicos auxiliares: recebem/visualizam a mesma demanda (view-only quando
        // sem permissão de relatórios). Nunca duplica o executor primário.
        const auxiliaryIds = [...new Set(dto.auxiliaryOperatorIds ?? [])].filter(
          (id) => id !== operation.operatorId,
        );
        for (const auxiliaryId of auxiliaryIds) {
          await this.assignments.createForOperationTx(
            tx,
            {
              operationId: operation.id,
              assignedBy: actor.id,
              assignedTo: auxiliaryId,
              notes: dto.observations ?? null,
              isPrimary: false,
            },
            actor.id,
            context,
          );
        }
        // Lembrete de manutenção: registra a previsão da próxima execução para OS
        // Preventiva/Instalação (exceto origem PMOC, que tem agenda própria).
        await this.reminders.syncFromOperationTx(tx, operation.id);
      }
      // Integrações que vinculam entidades dependentes (ex.: PMOC →
      // MaintenanceExecution) precisam terminar antes dos efeitos de conclusão.
      // Assim, a sincronização encontra o grafo completo dentro da mesma transação.
      await transactionHook?.(tx, operation.id);
      if (operation.status === 'COMPLETED') {
        await this.lifecycle.publishOperationCompletedTx(tx, operation.id, actor.id, context);
        await this.maintenance.syncOperationCompletedTx(tx, operation.id, actor.id, context);
      }
      return operation.id;
    });

    // Photos are persisted via the storage provider (non-transactional) after the
    // operation exists. A failed photo never blocks the operation.
    for (const photo of photos) {
      const storageKey = `operations/${operationId}/photos/${randomUUID()}.${photo.ext}`;
      try {
        await this.storage.save({ storageKey, content: photo.buffer });
        await this.prisma.operationPhoto.create({
          data: {
            operationId,
            createdById: actor.id,
            storageKey,
            caption: photo.caption,
            mimeType: photo.mimeType,
            fileSize: photo.buffer.length,
          },
        });
      } catch {
        await this.storage.delete(storageKey).catch(() => undefined);
      }
    }

    // Recibo emitido: extrai o valor total e lança automaticamente como ENTRADA
    // na conta geral (idempotente). Falha aqui nunca bloqueia o recibo.
    if (requestedDocumentType === DocumentTemplateType.RECEIPT && dto.receiptAmount != null) {
      await this.financial.syncReceiptEntry(operationId, actor.id, context).catch(() => undefined);
    }

    return this.operationOrThrow(operationId);
  }

  async update(
    id: string,
    dto: UpdateOperationDto,
    actor: AuthenticatedUser,
    context: OperationAuditContext,
  ): Promise<unknown> {
    await this.access.assertOperationAccess(actor, id, {
      resource: OPERATION_RESOURCE,
      resourceId: id,
      context,
    });
    await this.access.assertOperationNotDeleted(id);
    const existing = await this.prisma.operation.findUnique({
      where: { id },
      select: {
        id: true,
        customerId: true,
        addressId: true,
        operatorId: true,
        status: true,
        scheduledFor: true,
        startedAt: true,
        completedAt: true,
        type: true,
        requestedDocumentType: true,
        serviceValue: true,
        maintenanceReminderIntervalMonths: true,
        serviceTypes: true,
        referenceMonth: true,
        referenceYear: true,
        equipmentId: true,
        inspectedEquipments: { select: { equipmentId: true } },
        maintenanceExecution: { select: { plan: { select: { pmocPlan: { select: { id: true } } } } } },
        rvtExecution: { select: { id: true } },
        _count: { select: { photos: true } },
      },
    });
    if (!existing)
      throw new ApplicationException(
        ERROR_CODES.OPERATION_NOT_FOUND,
        'Atendimento não encontrado',
        HttpStatus.NOT_FOUND,
      );
    if (actor.role === Role.OPERATOR) {
      this.discardOperatorAdministrativeFields(dto);
    }
    const changedFields = Object.keys(dto) as Array<keyof UpdateOperationDto>;
    const coreEditRequested = changedFields.some((field) => OPERATION_CORE_EDIT_FIELDS.has(field));
    if (existing.status === OperationStatus.COMPLETED && changedFields.length > 0) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_COMPLETED_IMMUTABLE,
        'Operações concluídas não podem ser editadas. Crie uma cópia para um novo atendimento',
        HttpStatus.CONFLICT,
      );
    }
    if (dto.status === OperationStatus.CANCELED) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_INVALID_TRANSITION,
        'Utilize a ação de cancelamento da operação',
        HttpStatus.CONFLICT,
      );
    }
    if (existing.status === OperationStatus.CANCELED && coreEditRequested) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_INVALID_TRANSITION,
        'Reative a operação antes de editá-la',
        HttpStatus.CONFLICT,
      );
    }
    const managementEditRequested = changedFields.some((field) => {
      if (!OPERATION_MANAGEMENT_EDIT_FIELDS.has(field)) return false;
      switch (field) {
        case 'customerId':
          return dto.customerId !== existing.customerId;
        case 'addressId':
          return (dto.addressId ?? null) !== (existing.addressId ?? null);
        case 'equipmentId':
          return (dto.equipmentId ?? null) !== (existing.equipmentId ?? null);
        case 'type':
          return dto.type !== existing.type;
        case 'scheduledFor':
          return this.dateValue(dto.scheduledFor) !== this.dateValue(existing.scheduledFor);
        case 'serviceValue':
          return (dto.serviceValue ?? null) !==
            (existing.serviceValue == null ? null : Number(existing.serviceValue));
        case 'maintenanceReminderIntervalMonths':
          return (dto.maintenanceReminderIntervalMonths ?? null) !==
            (existing.maintenanceReminderIntervalMonths ?? null);
        default:
          return false;
      }
    });
    if (managementEditRequested && actor.role !== Role.OWNER && actor.role !== Role.MANAGER) {
      throw new ApplicationException(
        ERROR_CODES.FORBIDDEN,
        'Somente OWNER e MANAGER podem alterar os dados administrativos da operação',
        HttpStatus.FORBIDDEN,
      );
    }
    if (
      (existing.maintenanceExecution || existing.rvtExecution) &&
      (dto.customerId !== undefined || dto.equipmentId !== undefined || dto.type !== undefined)
    ) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_INVALID_TRANSITION,
        'Cliente, equipamento e tipo são definidos pelo planejamento vinculado e não podem ser alterados nesta operação',
        HttpStatus.CONFLICT,
      );
    }
    const targetCustomerId = dto.customerId ?? existing.customerId;
    const targetAddressId =
      dto.addressId === undefined ? (existing.addressId ?? undefined) : (dto.addressId ?? undefined);
    const targetEquipmentId =
      dto.equipmentId === undefined
        ? (existing.equipmentId ?? undefined)
        : (dto.equipmentId ?? undefined);
    if (
      dto.customerId !== undefined ||
      dto.addressId !== undefined ||
      dto.equipmentId !== undefined
    ) {
      await this.validateRelations(targetCustomerId, targetAddressId, targetEquipmentId);
    }
    await this.assertReminderIntervalAllowed(
      dto.type ?? existing.type,
      existing.requestedDocumentType,
      dto.maintenanceReminderIntervalMonths,
    );
    if (dto.type !== undefined || dto.serviceTypes !== undefined) {
      await this.serviceTypes.assertValidTypeKeys([
        ...(dto.type !== undefined ? [dto.type] : []),
        ...(dto.serviceTypes ?? []),
      ]);
    }
    if (dto.auxiliaryOperatorIds !== undefined && actor.role !== Role.OWNER && actor.role !== Role.MANAGER) {
      throw new ApplicationException(
        ERROR_CODES.FORBIDDEN,
        'Somente OWNER e MANAGER podem definir auxiliares técnicos',
        HttpStatus.FORBIDDEN,
      );
    }
    this.validateReferencePeriod(
      dto.referenceMonth ?? existing.referenceMonth ?? undefined,
      dto.referenceYear ?? existing.referenceYear ?? undefined,
    );
    const inspectedEquipments =
      dto.inspectedEquipments === undefined
        ? null
        : await this.resolveInspectedEquipments(targetCustomerId, dto.inspectedEquipments);
    if (actor.role === Role.OPERATOR && dto.inspectedEquipments !== undefined) {
      const allowedEquipmentIds = new Set([
        ...(existing.equipmentId ? [existing.equipmentId] : []),
        ...existing.inspectedEquipments.map((item) => item.equipmentId),
      ]);
      const unexpectedEquipment = dto.inspectedEquipments.find(
        (item) => !allowedEquipmentIds.has(item.equipmentId),
      );
      if (unexpectedEquipment) {
        throw new ApplicationException(
          ERROR_CODES.OPERATION_EQUIPMENT_INVALID,
          'O operador pode complementar somente equipamentos vinculados à Ordem de Serviço',
          HttpStatus.FORBIDDEN,
          { equipmentId: unexpectedEquipment.equipmentId },
        );
      }
    }
    await this.validateChecklistEquipments(targetCustomerId, dto.maintenanceChecklist);
    const photos = (dto.photos ?? []).map((p) => this.decodePhoto(p));
    if (existing._count.photos + photos.length > MAX_OPERATION_PHOTOS) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_PHOTO_INVALID,
        `São permitidas no máximo ${MAX_OPERATION_PHOTOS} fotos por atendimento`,
        HttpStatus.BAD_REQUEST,
      );
    }
    const signatureData = this.normalizeSignatureData(dto.signatureData);
    if (
      dto.status === 'COMPLETED' &&
      existing.maintenanceExecution?.plan.pmocPlan &&
      existing._count.photos + photos.length < PMOC_MIN_PROCEDURE_IMAGES
    ) {
      throw new ApplicationException(
        ERROR_CODES.PMOC_EVIDENCE_REQUIRED,
        `A execução PMOC precisa de pelo menos ${PMOC_MIN_PROCEDURE_IMAGES} imagens antes da conclusão`,
        HttpStatus.CONFLICT,
        {
          required: PMOC_MIN_PROCEDURE_IMAGES,
          current: existing._count.photos + photos.length,
        },
      );
    }
    // Se o tipo mudou para um que NÃO gera lembrete, zera o intervalo salvo
    // (antes fixo em Preventiva/Instalação; agora vem do catálogo).
    const clearsReminderInterval =
      dto.type !== undefined &&
      !(await this.serviceTypes.getReminderConfigByKey(dto.type))?.generatesReminder;
    await this.prisma.$transaction(async (tx) => {
      await tx.operation.update({
        where: { id },
        data: {
          ...(dto.customerId !== undefined ? { customerId: dto.customerId } : {}),
          ...(dto.addressId !== undefined ? { addressId: dto.addressId } : {}),
          ...(dto.equipmentId !== undefined ? { equipmentId: dto.equipmentId } : {}),
          ...(dto.type !== undefined ? { type: dto.type } : {}),
          ...(dto.status ? { status: dto.status } : {}),
          ...(dto.serviceTypes !== undefined || dto.type !== undefined
            ? {
                serviceTypes: this.operationTypes(
                  dto.type ?? existing.type,
                  dto.serviceTypes ?? existing.serviceTypes,
                ),
              }
            : {}),
          ...(dto.scheduledFor !== undefined
            ? { scheduledFor: dto.scheduledFor ? new Date(dto.scheduledFor) : null }
            : {}),
          ...(dto.startedAt ? { startedAt: new Date(dto.startedAt) } : {}),
          ...(dto.status === OperationStatus.IN_PROGRESS && !existing.startedAt && !dto.startedAt
            ? { startedAt: new Date() }
            : {}),
          ...(dto.completedAt ? { completedAt: new Date(dto.completedAt) } : {}),
          ...(dto.status === OperationStatus.COMPLETED && !existing.completedAt && !dto.completedAt
            ? { completedAt: new Date() }
            : {}),
          ...(dto.checklist ? { checklist: this.normalizeChecklist(dto.checklist) } : {}),
          ...(dto.observations !== undefined ? { observations: dto.observations } : {}),
          ...(dto.reportedIssue !== undefined ? { reportedIssue: dto.reportedIssue } : {}),
          ...(dto.serviceDescription !== undefined
            ? { serviceDescription: dto.serviceDescription }
            : {}),
          ...(dto.serviceValue !== undefined ? { serviceValue: dto.serviceValue } : {}),
          ...(dto.maintenanceReminderIntervalMonths !== undefined
            ? { maintenanceReminderIntervalMonths: dto.maintenanceReminderIntervalMonths }
            : {}),
          ...(clearsReminderInterval ? { maintenanceReminderIntervalMonths: null } : {}),
          ...(dto.receiptNumber !== undefined ? { receiptNumber: dto.receiptNumber } : {}),
          ...(dto.receiptIssuedAt !== undefined
            ? { receiptIssuedAt: new Date(dto.receiptIssuedAt) }
            : {}),
          ...(dto.receiptAmount !== undefined ? { receiptAmount: dto.receiptAmount } : {}),
          ...(dto.receiptAmountInWords !== undefined
            ? { receiptAmountInWords: dto.receiptAmountInWords }
            : {}),
          ...(dto.receiptService !== undefined ? { receiptService: dto.receiptService } : {}),
          ...(dto.receiptDescription !== undefined
            ? { receiptDescription: dto.receiptDescription }
            : {}),
          ...(dto.receiptWarrantyDays !== undefined
            ? { receiptWarrantyDays: dto.receiptWarrantyDays }
            : {}),
          ...(dto.receiptDeclaration !== undefined
            ? { receiptDeclaration: dto.receiptDeclaration }
            : {}),
          ...(dto.technicalDiagnosis !== undefined
            ? { technicalDiagnosis: dto.technicalDiagnosis }
            : {}),
          ...(dto.technicalRecommendations !== undefined
            ? { technicalRecommendations: dto.technicalRecommendations }
            : {}),
          ...(dto.technicalOpinionObjective !== undefined
            ? { technicalOpinionObjective: dto.technicalOpinionObjective }
            : {}),
          ...(dto.technicalOpinionObjectiveItems !== undefined
            ? { technicalOpinionObjectiveItems: dto.technicalOpinionObjectiveItems }
            : {}),
          ...(dto.technicalOpinionConditions !== undefined
            ? { technicalOpinionConditions: dto.technicalOpinionConditions }
            : {}),
          ...(dto.technicalOpinionAnalysis !== undefined
            ? { technicalOpinionAnalysis: dto.technicalOpinionAnalysis }
            : {}),
          ...(dto.technicalOpinionConclusion !== undefined
            ? { technicalOpinionConclusion: dto.technicalOpinionConclusion }
            : {}),
          ...(dto.technicalOpinionConclusionItems !== undefined
            ? { technicalOpinionConclusionItems: dto.technicalOpinionConclusionItems }
            : {}),
          ...(dto.technicalOpinionRecommendations !== undefined
            ? { technicalOpinionRecommendations: dto.technicalOpinionRecommendations }
            : {}),
          ...(dto.technicalOpinionResponsible !== undefined
            ? { technicalOpinionResponsible: dto.technicalOpinionResponsible }
            : {}),
          ...(dto.technicalOpinionCrea !== undefined
            ? { technicalOpinionCrea: dto.technicalOpinionCrea }
            : {}),
          ...(dto.referenceMonth !== undefined ? { referenceMonth: dto.referenceMonth } : {}),
          ...(dto.referenceYear !== undefined ? { referenceYear: dto.referenceYear } : {}),
          ...(dto.maintenanceType !== undefined ? { maintenanceType: dto.maintenanceType } : {}),
          ...(signatureData
            ? {
                signatureData,
                customerSignerName: dto.customerSignerName ?? null,
                customerSignerRole: dto.customerSignerRole ?? null,
                signedAt: dto.signedAt ? new Date(dto.signedAt) : new Date(),
              }
            : {}),
        },
      });
      if (dto.auxiliaryOperatorIds !== undefined) {
        await this.assignments.syncAuxiliaryAssignmentsTx(
          tx,
          id,
          existing.operatorId,
          dto.auxiliaryOperatorIds,
          actor.id,
          context,
        );
      }
      if (dto.status !== undefined && dto.status !== existing.status) {
        await this.syncAssignmentStatusTx(tx, id, dto.status, actor.id);
      }
      const documentChangedFields = Object.keys(dto).filter((field) => field !== 'auxiliaryOperatorIds');
      if (documentChangedFields.length > 0) await this.markDocumentsChangedTx(tx, id, actor, documentChangedFields);
      if (dto.maintenanceChecklist !== undefined) {
        await tx.operationMaintenanceChecklistItem.deleteMany({ where: { operationId: id } });
        if (dto.maintenanceChecklist.length > 0) {
          await tx.operationMaintenanceChecklistItem.createMany({
            data: dto.maintenanceChecklist.map((item, position) => ({
              operationId: id,
              maintenanceType: item.maintenanceType,
              description: item.description,
              executed: item.executed,
              result: item.result ?? (item.executed ? 'YES' : 'NO'),
              equipmentId: item.equipmentId ?? null,
              pmocUnit: item.pmocUnit ?? null,
              observations: item.observations ?? null,
              position,
            })),
          });
        }
      }
      if (inspectedEquipments !== null) {
        await this.completeMissingEquipmentProfilesTx(
          tx,
          id,
          dto.inspectedEquipments,
          actor,
          context,
        );
        await tx.operationInspectedEquipment.deleteMany({ where: { operationId: id } });
        if (inspectedEquipments.length > 0) {
          await tx.operationInspectedEquipment.createMany({
            data: inspectedEquipments.map((item) => ({ operationId: id, ...item })),
          });
        }
      }
      await tx.auditLog.create({
        data: this.audit(
          OPERATION_AUDIT_ACTIONS.OPERATION_UPDATED,
          OPERATION_RESOURCE,
          actor,
          context,
          {
            operationId: id,
            changedFields: Object.keys(dto),
          },
        ),
      });
      if (dto.status === 'COMPLETED' && existing.status !== 'COMPLETED') {
        await this.lifecycle.publishOperationCompletedTx(tx, id, actor.id, context);
        await this.maintenance.syncOperationCompletedTx(tx, id, actor.id, context);
        await this.reminders.syncFromOperationTx(tx, id);
      } else if (
        dto.status !== undefined ||
        dto.type !== undefined ||
        dto.scheduledFor !== undefined ||
        dto.completedAt !== undefined ||
        dto.maintenanceReminderIntervalMonths !== undefined
      ) {
        await this.reminders.syncFromOperationTx(tx, id);
      }
    });
    for (const photo of photos) {
      const storageKey = `operations/${id}/photos/${randomUUID()}.${photo.ext}`;
      try {
        await this.storage.save({ storageKey, content: photo.buffer });
        await this.prisma.operationPhoto.create({
          data: {
            operationId: id,
            createdById: actor.id,
            storageKey,
            caption: photo.caption,
            mimeType: photo.mimeType,
            fileSize: photo.buffer.length,
          },
        });
        await this.prisma.auditLog.create({
          data: this.audit(OPERATION_AUDIT_ACTIONS.OPERATION_PHOTO_UPLOADED, OPERATION_PHOTO_RESOURCE, actor, context, { operationId: id, caption: photo.caption }),
        });
      } catch (error) {
        await this.storage.delete(storageKey).catch(() => undefined);
        throw error;
      }
    }
    // Recibo emitido a partir de uma OS existente (atualiza a operação com o
    // valor): lança automaticamente a ENTRADA na conta geral (idempotente).
    if (dto.receiptAmount != null) {
      await this.financial.syncReceiptEntry(id, actor.id, context).catch(() => undefined);
    }
    return this.operationOrThrow(id);
  }

  /**
   * Exclusão LÓGICA de uma operação (só OWNER), em qualquer status — inclusive
   * concluída. Nada é apagado: a operação e os documentos ficam na base para
   * auditoria, fora das listas, e podem ser restaurados. Na mesma transação:
   * - devolve ao estoque os materiais lançados (movimentação de retorno);
   * - cancela os lançamentos financeiros ativos do recibo/operação (estornando
   *   o saldo dos já pagos);
   * - retira a operação dos pagamentos de comissão e recalcula cada pagamento;
   * - cancela as atribuições ativas (o técnico perde o acesso) e dispensa o
   *   lembrete de manutenção pendente;
   * - marca os documentos da operação como excluídos.
   * O que foi estornado fica em `deletionSnapshot`, para `restore` desfazer.
   */
  async remove(
    id: string,
    actor: AuthenticatedUser,
    context: OperationAuditContext,
  ): Promise<{ deleted: true }> {
    const inventory = this.inventoryOrThrow();
    const operation = await this.prisma.operation.findUnique({
      where: { id },
      select: { id: true, number: true, status: true, deletedAt: true },
    });
    if (!operation) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_NOT_FOUND,
        'Atendimento não encontrado',
        HttpStatus.NOT_FOUND,
      );
    }
    if (operation.deletedAt) return { deleted: true };

    await this.prisma.$transaction(
      async (tx) => {
        const now = new Date();
        // Pedido duplicado (duplo clique): o segundo encontra a marca e sai.
        const current = await tx.operation.findUnique({ where: { id }, select: { deletedAt: true } });
        if (!current || current.deletedAt) return;
        // Os estornos rodam com a operação ainda ativa; a marca de excluída
        // entra por último, com o snapshot do que foi estornado.
        const parts = await inventory.returnOperationMaterialsTx(tx, operation, actor, context);
        const financialEntries = await this.financial.cancelOperationEntriesTx(tx, id, actor.id, context);
        const commissionPayments = await this.removeFromCommissionPaymentsTx(tx, id);

        const assignments = await tx.assignment.findMany({
          where: { operationId: id, status: { notIn: [AssignmentStatus.CANCELED, AssignmentStatus.REJECTED] } },
          select: { id: true, status: true, operatorVisible: true },
        });
        for (const assignment of assignments) {
          await tx.assignment.update({
            where: { id: assignment.id },
            data: { status: AssignmentStatus.CANCELED, operatorVisible: false, canceledAt: now },
          });
          await tx.assignmentHistory.create({
            data: {
              assignmentId: assignment.id,
              operationId: id,
              event: AssignmentEventType.CANCELED,
              actorId: actor.id,
              previousStatus: assignment.status,
              newStatus: AssignmentStatus.CANCELED,
              notes: 'Atendimento excluído pela gestão',
            },
          });
        }
        const reminder = await tx.maintenanceReminder.findFirst({
          where: { operationId: id, status: MaintenanceReminderStatus.PENDING },
          select: { id: true, status: true },
        });
        if (reminder) {
          await tx.maintenanceReminder.update({
            where: { id: reminder.id },
            data: { status: MaintenanceReminderStatus.DISMISSED },
          });
        }
        const documents = await tx.operationDocument.findMany({
          where: { operationId: id, deletedAt: null },
          select: { id: true },
        });
        await tx.operationDocument.updateMany({
          where: { id: { in: documents.map((document) => document.id) } },
          data: { deletedAt: now, deletedById: actor.id },
        });

        const snapshot: OperationDeletionSnapshot = {
          version: 1,
          previousStatus: operation.status,
          parts,
          financialEntries,
          commissionPayments,
          assignments,
          reminder,
          documents: documents.map((document) => document.id),
        };
        await tx.operation.update({
          where: { id },
          data: {
            deletedAt: now,
            deletedById: actor.id,
            deletionSnapshot: snapshot,
          },
        });
        await tx.auditLog.create({
          data: this.audit(OPERATION_AUDIT_ACTIONS.OPERATION_DELETED, OPERATION_RESOURCE, actor, context, {
            operationId: id,
            number: operation.number,
            previousStatus: operation.status,
            permanent: false,
            materialsReturned: parts.length,
            financialEntriesCanceled: financialEntries.length,
            commissionPayments,
            assignmentsCanceled: assignments.length,
            reminderDismissed: Boolean(reminder),
            documentsDeleted: documents.length,
          }),
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000 },
    );
    return { deleted: true };
  }

  /**
   * Restaura uma operação excluída (só OWNER), desfazendo o que a exclusão
   * estornou: baixa de novo os materiais (falta de saldo aborta tudo), reativa
   * os lançamentos financeiros cancelados, devolve as atribuições e o lembrete
   * ao estado anterior e restaura os documentos excluídos junto. A comissão
   * NÃO volta para o pagamento antigo: a operação reaparece como não paga no
   * próximo fechamento.
   */
  async restore(
    id: string,
    actor: AuthenticatedUser,
    context: OperationAuditContext,
  ): Promise<unknown> {
    const inventory = this.inventoryOrThrow();
    const operation = await this.prisma.operation.findUnique({
      where: { id },
      select: { id: true, number: true, deletedAt: true, deletionSnapshot: true },
    });
    if (!operation) {
      throw new ApplicationException(ERROR_CODES.OPERATION_NOT_FOUND, 'Atendimento não encontrado', HttpStatus.NOT_FOUND);
    }
    if (!operation.deletedAt) {
      throw new ApplicationException(ERROR_CODES.OPERATION_NOT_DELETED, 'Este atendimento não está excluído', HttpStatus.CONFLICT);
    }
    const snapshot = parseDeletionSnapshot(operation.deletionSnapshot);
    try {
      await this.prisma.$transaction(
        async (tx) => {
          const claimed = await tx.operation.updateMany({
            where: { id, deletedAt: { not: null } },
            data: { deletedAt: null, deletedById: null, deletionSnapshot: Prisma.DbNull },
          });
          if (claimed.count !== 1) return;
          const materialsConsumed = await inventory.reconsumeOperationMaterialsTx(tx, operation, snapshot.parts, actor, context);
          const financialEntriesRestored = await this.financial.restoreOperationEntriesTx(tx, id, snapshot.financialEntries, actor.id, context);
          for (const previous of snapshot.assignments) {
            const restored = await tx.assignment.updateMany({
              where: { id: previous.id, status: AssignmentStatus.CANCELED },
              data: { status: previous.status, operatorVisible: previous.operatorVisible, canceledAt: null },
            });
            if (restored.count !== 1) continue;
            await tx.assignmentHistory.create({
              data: {
                assignmentId: previous.id,
                operationId: id,
                event: AssignmentEventType.REASSIGNED,
                actorId: actor.id,
                previousStatus: AssignmentStatus.CANCELED,
                newStatus: previous.status,
                notes: 'Atendimento restaurado pela gestão',
              },
            });
          }
          if (snapshot.reminder) {
            await tx.maintenanceReminder.updateMany({
              where: { id: snapshot.reminder.id, status: MaintenanceReminderStatus.DISMISSED },
              data: { status: snapshot.reminder.status },
            });
          }
          const documents = await tx.operationDocument.updateMany({
            where: { id: { in: snapshot.documents }, operationId: id, deletedAt: { not: null } },
            data: { deletedAt: null, deletedById: null },
          });
          await tx.auditLog.create({
            data: this.audit(OPERATION_AUDIT_ACTIONS.OPERATION_RESTORED, OPERATION_RESOURCE, actor, context, {
              operationId: id,
              number: operation.number,
              deletedAt: operation.deletedAt?.toISOString(),
              materialsConsumed,
              financialEntriesRestored,
              assignmentsRestored: snapshot.assignments.length,
              reminderRestored: Boolean(snapshot.reminder),
              documentsRestored: documents.count,
            }),
          });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000 },
      );
    } catch (error) {
      if (error instanceof ApplicationException && error.code === ERROR_CODES.INVENTORY_NEGATIVE_STOCK) {
        throw new ApplicationException(
          ERROR_CODES.INVENTORY_NEGATIVE_STOCK,
          'Não há estoque suficiente para lançar de novo os materiais deste atendimento. Ajuste o estoque e tente restaurar novamente.',
          HttpStatus.CONFLICT,
        );
      }
      throw error;
    }
    return this.operationOrThrow(id);
  }

  private inventoryOrThrow(): InventoryService {
    if (!this.inventory) {
      throw new ApplicationException(
        ERROR_CODES.INTERNAL_SERVER_ERROR,
        'Serviço de estoque indisponível',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
    return this.inventory;
  }

  /**
   * Retira a operação dos pagamentos de comissão já feitos e recalcula o valor
   * e a quantidade de cada pagamento afetado; pagamento sem lançamentos é
   * removido. Devolve o que mudou, para a auditoria.
   */
  private async removeFromCommissionPaymentsTx(
    tx: Prisma.TransactionClient,
    operationId: string,
  ): Promise<Array<{ paymentId: string; previousAmount: string; amount: string | null }>> {
    const entries = await tx.commissionEntry.findMany({
      where: { operationId },
      select: { paymentId: true },
    });
    const paymentIds = [...new Set(entries.map((entry) => entry.paymentId))];
    await tx.commissionEntry.deleteMany({ where: { operationId } });
    const changes: Array<{ paymentId: string; previousAmount: string; amount: string | null }> = [];
    for (const paymentId of paymentIds) {
      const payment = await tx.commissionPayment.findUniqueOrThrow({
        where: { id: paymentId },
        select: { amount: true, entries: { select: { amount: true } } },
      });
      if (payment.entries.length === 0) {
        await tx.commissionPayment.delete({ where: { id: paymentId } });
        changes.push({ paymentId, previousAmount: payment.amount.toString(), amount: null });
        continue;
      }
      const amount = payment.entries.reduce((sum, entry) => sum.plus(entry.amount), new Prisma.Decimal(0));
      await tx.commissionPayment.update({
        where: { id: paymentId },
        data: { amount, operationCount: payment.entries.length },
      });
      changes.push({ paymentId, previousAmount: payment.amount.toString(), amount: amount.toString() });
    }
    return changes;
  }

  async cancel(
    id: string,
    actor: AuthenticatedUser,
    context: OperationAuditContext,
  ): Promise<unknown> {
    const operation = await this.prisma.operation.findUnique({
      where: { id },
      select: { id: true, number: true, status: true, deletedAt: true },
    });
    if (!operation) {
      throw new ApplicationException(ERROR_CODES.OPERATION_NOT_FOUND, 'Atendimento não encontrado', HttpStatus.NOT_FOUND);
    }
    if (operation.deletedAt) throw operationDeletedError();
    if (operation.status === OperationStatus.COMPLETED) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_COMPLETED_IMMUTABLE,
        'Operações concluídas não podem ser canceladas',
        HttpStatus.CONFLICT,
      );
    }
    if (operation.status === OperationStatus.CANCELED) return this.operationOrThrow(id);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const assignments = await tx.assignment.findMany({
        where: { operationId: id, status: { notIn: [AssignmentStatus.CANCELED, AssignmentStatus.REJECTED] } },
        select: { id: true, status: true },
      });
      const updated = await tx.operation.updateMany({
        where: { id, status: operation.status },
        data: { status: OperationStatus.CANCELED },
      });
      if (updated.count !== 1) {
        throw new ApplicationException(ERROR_CODES.OPERATION_INVALID_TRANSITION, 'A operação foi alterada por outra requisição', HttpStatus.CONFLICT);
      }
      for (const assignment of assignments) {
        await tx.assignment.update({
          where: { id: assignment.id },
          data: { status: AssignmentStatus.CANCELED, operatorVisible: false, canceledAt: now },
        });
        await tx.assignmentHistory.create({
          data: {
            assignmentId: assignment.id,
            operationId: id,
            event: AssignmentEventType.CANCELED,
            actorId: actor.id,
            previousStatus: assignment.status,
            newStatus: AssignmentStatus.CANCELED,
            notes: 'Operação cancelada pela gestão',
          },
        });
      }
      await tx.auditLog.create({
        data: this.audit(OPERATION_AUDIT_ACTIONS.OPERATION_CANCELED, OPERATION_RESOURCE, actor, context, {
          operationId: id,
          number: operation.number,
          previousStatus: operation.status,
        }),
      });
      await this.markDocumentsChangedTx(tx, id, actor, ['status']);
      await this.reminders.syncFromOperationTx(tx, id);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    return this.operationOrThrow(id);
  }

  async reactivate(
    id: string,
    actor: AuthenticatedUser,
    context: OperationAuditContext,
  ): Promise<unknown> {
    const operation = await this.prisma.operation.findUnique({
      where: { id },
      select: { id: true, number: true, status: true, deletedAt: true },
    });
    if (!operation) {
      throw new ApplicationException(ERROR_CODES.OPERATION_NOT_FOUND, 'Atendimento não encontrado', HttpStatus.NOT_FOUND);
    }
    if (operation.deletedAt) throw operationDeletedError();
    if (operation.status !== OperationStatus.CANCELED) {
      throw new ApplicationException(ERROR_CODES.OPERATION_INVALID_TRANSITION, 'Somente operações canceladas podem ser reativadas', HttpStatus.CONFLICT);
    }
    await this.prisma.$transaction(async (tx) => {
      const assignment = await tx.assignment.findFirst({
        where: {
          operationId: id,
          isPrimary: true,
          status: AssignmentStatus.CANCELED,
          assignee: { isActive: true, disabledAt: null },
        },
        orderBy: { assignedAt: 'desc' },
        select: { id: true, assignedTo: true, status: true },
      });
      const now = new Date();
      const updated = await tx.operation.updateMany({
        where: { id, status: OperationStatus.CANCELED },
        data: { status: OperationStatus.PENDING, startedAt: null, completedAt: null },
      });
      if (updated.count !== 1) {
        throw new ApplicationException(ERROR_CODES.OPERATION_INVALID_TRANSITION, 'A operação foi alterada por outra requisição', HttpStatus.CONFLICT);
      }
      if (assignment) {
        const restored = await tx.assignment.updateMany({
          where: { id: assignment.id, status: AssignmentStatus.CANCELED },
          data: {
            assignedBy: actor.id,
            assignedAt: now,
            status: AssignmentStatus.ASSIGNED,
            operatorVisible: true,
            authorizedAt: now,
            authorizedBy: actor.id,
            acceptedAt: null,
            startedAt: null,
            completedAt: null,
            canceledAt: null,
            rejectedAt: null,
            rejectionReason: null,
          },
        });
        if (restored.count !== 1) {
          throw new ApplicationException(
            ERROR_CODES.OPERATION_INVALID_TRANSITION,
            'A atribuição foi alterada por outra requisição',
            HttpStatus.CONFLICT,
          );
        }
        await tx.assignmentHistory.create({
          data: {
            assignmentId: assignment.id,
            operationId: id,
            event: AssignmentEventType.ASSIGNED,
            actorId: actor.id,
            previousStatus: AssignmentStatus.CANCELED,
            newStatus: AssignmentStatus.ASSIGNED,
            notes: 'Atribuição restaurada pela reativação da operação',
          },
        });
      }
      await tx.auditLog.create({
        data: this.audit(OPERATION_AUDIT_ACTIONS.OPERATION_REACTIVATED, OPERATION_RESOURCE, actor, context, {
          operationId: id,
          number: operation.number,
          previousStatus: operation.status,
          assignmentRestored: Boolean(assignment),
          assignedTo: assignment?.assignedTo ?? null,
        }),
      });
      await this.markDocumentsChangedTx(tx, id, actor, ['status']);
      await this.reminders.syncFromOperationTx(tx, id);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    return this.operationOrThrow(id);
  }

  async addFieldEquipments(
    id: string,
    dto: CreateOperationFieldEquipmentsDto,
    actor: AuthenticatedUser,
    context: OperationAuditContext,
  ): Promise<unknown> {
    await this.access.assertOperationAccess(actor, id, {
      resource: OPERATION_RESOURCE,
      resourceId: id,
      context,
    });
    await this.access.assertOperationNotDeleted(id);
    const existingIds = [...new Set(dto.existingEquipmentIds ?? [])];
    const drafts = dto.newEquipments ?? [];
    if (existingIds.length + drafts.length === 0 || existingIds.length + drafts.length > 20) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_EQUIPMENT_INVALID,
        'Selecione ou cadastre ao menos um equipamento, respeitando o limite de 20 itens',
        HttpStatus.BAD_REQUEST,
      );
    }
    for (const item of drafts) {
      if (!item.manufacturer?.trim() && !item.model?.trim()) {
        throw new ApplicationException(
          ERROR_CODES.OPERATION_EQUIPMENT_INVALID,
          'Informe ao menos a marca ou o modelo de cada novo equipamento',
          HttpStatus.BAD_REQUEST,
        );
      }
    }

    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${id}))`;
        const operation = await tx.operation.findUnique({
          where: { id },
          select: {
            id: true,
            customerId: true,
            addressId: true,
            equipmentId: true,
            status: true,
            inspectedEquipments: { select: { equipmentId: true } },
            rvtExecution: { select: { rvtPlanId: true } },
          },
        });
        if (!operation) {
          throw new ApplicationException(
            ERROR_CODES.OPERATION_NOT_FOUND,
            'Atendimento não encontrado',
            HttpStatus.NOT_FOUND,
          );
        }
        if (operation.status !== OperationStatus.IN_PROGRESS) {
          throw new ApplicationException(
            ERROR_CODES.OPERATION_INVALID_TRANSITION,
            'Os equipamentos só podem ser coletados durante um atendimento em execução',
            HttpStatus.CONFLICT,
          );
        }
        if ((operation.equipmentId || operation.inspectedEquipments.length > 0) && !operation.rvtExecution) {
          throw new ApplicationException(
            ERROR_CODES.OPERATION_EQUIPMENT_INVALID,
            'Esta Ordem de Serviço já possui equipamentos definidos',
            HttpStatus.CONFLICT,
          );
        }

        const existing = existingIds.length
          ? await tx.equipment.findMany({
              where: {
                id: { in: existingIds },
                customerId: operation.customerId,
                isActive: true,
                disabledAt: null,
              },
              select: {
                id: true,
                sector: true,
                manufacturer: true,
                model: true,
                capacity: true,
                tag: true,
                serialNumber: true,
              },
            })
          : [];
        if (existing.length !== existingIds.length) {
          throw new ApplicationException(
            ERROR_CODES.OPERATION_EQUIPMENT_INVALID,
            'Um dos equipamentos selecionados não pertence ao cliente ou não está ativo',
            HttpStatus.BAD_REQUEST,
          );
        }

        const created = await this.createFieldEquipmentsTx(tx, operation.customerId, operation.addressId, drafts, actor, context, id);

        const selected = [...existing, ...created];
        await tx.operation.update({ where: { id }, data: { equipmentId: selected[0].id } });
        if (operation.inspectedEquipments.length > 0) {
          await tx.operationInspectedEquipment.deleteMany({ where: { operationId: id } });
        }
        await tx.operationInspectedEquipment.createMany({
          data: selected.map((item, position) => ({
            operationId: id,
            equipmentId: item.id,
            position,
            sector: item.sector?.trim() || 'Não informado',
            brandSnapshot: item.manufacturer?.trim() || null,
            modelSnapshot: item.model?.trim() || null,
            capacitySnapshot: item.capacity?.trim() || null,
            tagSnapshot: item.tag,
            serialSnapshot: item.serialNumber,
          })),
        });
        if (operation.rvtExecution && created.length > 0) {
          const lastPosition = await tx.rvtPlanEquipment.aggregate({ where: { rvtPlanId: operation.rvtExecution.rvtPlanId }, _max: { position: true } });
          await tx.rvtPlanEquipment.createMany({
            data: created.map((item, index) => ({ rvtPlanId: operation.rvtExecution!.rvtPlanId, equipmentId: item.id, position: (lastPosition._max.position ?? -1) + index + 1 })),
            skipDuplicates: true,
          });
        }
        await this.markDocumentsChangedTx(tx, id, actor, ['equipmentId', 'inspectedEquipments']);
        await tx.auditLog.create({
          data: this.audit('OPERATION_FIELD_EQUIPMENTS_ATTACHED', OPERATION_RESOURCE, actor, context, {
            operationId: id,
            equipmentIds: selected.map((item) => item.id),
            createdEquipmentIds: created.map((item) => item.id),
          }),
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    return this.operationOrThrow(id);
  }

  /**
   * Technical-responsible approval: REVIEW → COMPLETED. Fires the completion
   * side-effects (asset lifecycle event + maintenance/PMOC execution sync) that
   * are intentionally deferred while the operation awaits review.
   */
  async approve(
    id: string,
    actor: AuthenticatedUser,
    context: OperationAuditContext,
  ): Promise<unknown> {
    await this.access.assertOperationNotDeleted(id);
    const cancellation = await this.prisma.operationCancellation.findFirst({ where: { operationId: id, status: 'REQUESTED' }, select: { id: true } });
    if (cancellation) throw new ApplicationException(ERROR_CODES.OPERATION_INVALID_TRANSITION, 'Use a decisão de cancelamento para concluir esta análise', HttpStatus.CONFLICT);
    await this.prisma.$transaction(async (tx) => {
      const transition = await tx.operation.updateMany({
        where: { id, status: 'REVIEW' },
        data: { status: 'COMPLETED' },
      });
      if (transition.count !== 1) {
        const exists = await tx.operation.findUnique({ where: { id }, select: { status: true } });
        if (!exists)
          throw new ApplicationException(
            ERROR_CODES.OPERATION_NOT_FOUND,
            'Atendimento não encontrado',
            HttpStatus.NOT_FOUND,
          );
        throw new ApplicationException(
          ERROR_CODES.OPERATION_INVALID_TRANSITION,
          'Somente atendimentos aguardando revisão podem ser aprovados',
          HttpStatus.CONFLICT,
          { status: exists.status },
        );
      }
      await tx.auditLog.create({
        data: this.audit(
          OPERATION_AUDIT_ACTIONS.OPERATION_APPROVED,
          OPERATION_RESOURCE,
          actor,
          context,
          { operationId: id },
        ),
      });
      await this.lifecycle.publishOperationCompletedTx(tx, id, actor.id, context);
      await this.maintenance.syncOperationCompletedTx(tx, id, actor.id, context);
      await this.reminders.syncFromOperationTx(tx, id);
    });
    return this.operationOrThrow(id);
  }

  async getPhoto(
    photoId: string,
    actor: AuthenticatedUser,
    context: OperationAuditContext,
  ): Promise<unknown> {
    await this.access.assertPhotoAccess(actor, photoId, {
      resource: OPERATION_PHOTO_RESOURCE,
      resourceId: photoId,
      context,
    });
    const photo = await this.prisma.operationPhoto.findUnique({
      where: { id: photoId },
      include: { createdBy: { select: { id: true, name: true, role: true } } },
    });
    if (!photo)
      throw new ApplicationException(
        ERROR_CODES.OPERATION_PHOTO_NOT_FOUND,
        'Foto do atendimento não encontrada',
        HttpStatus.NOT_FOUND,
      );
    const stored = await this.storage.get(photo.storageKey);
    return {
      id: photo.id,
      caption: photo.caption,
      mimeType: photo.mimeType,
      fileSize: photo.fileSize,
      createdAt: photo.createdAt,
      createdBy: photo.createdBy,
      contentBase64: stored.content.toString('base64'),
    };
  }

  async updatePhoto(photoId: string, caption: string, actor: AuthenticatedUser, context: OperationAuditContext): Promise<unknown> {
    this.assertPhotoManagement(actor);
    const photo = await this.photoOrThrow(photoId);
    await this.access.assertOperationNotDeleted(photo.operationId);
    await this.prisma.$transaction(async (tx) => {
      await tx.operationPhoto.update({ where: { id: photoId }, data: { caption: caption || null } });
      await this.markDocumentsChangedTx(tx, photo.operationId, actor, ['photos.caption']);
      await tx.auditLog.create({ data: this.audit(OPERATION_AUDIT_ACTIONS.OPERATION_PHOTO_CAPTION_UPDATED, OPERATION_PHOTO_RESOURCE, actor, context, { operationId: photo.operationId, photoId, previousCaption: photo.caption, caption: caption || null }) });
    });
    return this.operationOrThrow(photo.operationId);
  }

  async deletePhoto(photoId: string, actor: AuthenticatedUser, context: OperationAuditContext): Promise<unknown> {
    this.assertPhotoManagement(actor);
    const photo = await this.photoOrThrow(photoId);
    await this.access.assertOperationNotDeleted(photo.operationId);
    await this.prisma.$transaction(async (tx) => {
      await tx.operationPhoto.delete({ where: { id: photoId } });
      await this.markDocumentsChangedTx(tx, photo.operationId, actor, ['photos']);
      await tx.auditLog.create({ data: this.audit(OPERATION_AUDIT_ACTIONS.OPERATION_PHOTO_DELETED, OPERATION_PHOTO_RESOURCE, actor, context, { operationId: photo.operationId, photoId, caption: photo.caption }) });
    });
    await this.storage.delete(photo.storageKey).catch(() => undefined);
    return this.operationOrThrow(photo.operationId);
  }

  private normalizeChecklist(items?: OperationChecklistItemDto[]): Prisma.InputJsonValue {
    return (items ?? []).map((item) => ({
      label: item.label,
      done: item.done,
      note: item.note ?? null,
    }));
  }

  private operationTypes(primary: OperationType, values?: OperationType[]): OperationType[] {
    return [...new Set([primary, ...(values ?? [])])];
  }

  private equipmentTypeFromTags(tags: string[]): EquipmentType {
    for (const type of Object.values(EquipmentType)) {
      const tag = `legacy-${type.toLowerCase().replaceAll('_', '-')}`;
      if (tags.includes(tag)) return type;
    }
    return EquipmentType.OTHER;
  }

  private validateReferencePeriod(month?: number, year?: number): void {
    if ((month === undefined) !== (year === undefined)) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_REFERENCE_PERIOD_INVALID,
        'Informe mês e ano de referência juntos',
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  private async assertReminderIntervalAllowed(
    type: OperationType,
    documentType: DocumentTemplateType,
    intervalMonths?: number | null,
  ): Promise<void> {
    if (intervalMonths == null) return;
    const config = await this.serviceTypes.getReminderConfigByKey(type);
    if (!config?.generatesReminder || documentType === DocumentTemplateType.PMOC) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_INVALID_TRANSITION,
        'O intervalo de lembrete está disponível somente para tipos de serviço com lembrete habilitado, fora do PMOC',
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  private dateValue(value: string | Date | null | undefined): number | null {
    if (value == null) return null;
    const timestamp = value instanceof Date ? value.getTime() : new Date(value).getTime();
    return Number.isNaN(timestamp) ? null : timestamp;
  }

  private discardOperatorAdministrativeFields(dto: UpdateOperationDto): void {
    for (const field of OPERATION_MANAGEMENT_EDIT_FIELDS) {
      delete dto[field];
    }
  }

  private async resolveInspectedEquipments(
    customerId: string,
    items?: Array<{
      equipmentId: string;
      sector?: string;
      systemType?: string;
      currentSituation?: string;
      manufacturer?: string;
      model?: string;
      capacity?: string;
    }>,
  ): Promise<InspectedEquipmentSnapshot[]> {
    if (!items?.length) return [];
    const uniqueIds = [...new Set(items.map((item) => item.equipmentId))];
    if (uniqueIds.length !== items.length) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_EQUIPMENT_INVALID,
        'Não repita o mesmo equipamento inspecionado',
        HttpStatus.BAD_REQUEST,
      );
    }
    const equipments = await this.prisma.equipment.findMany({
      where: { id: { in: uniqueIds }, customerId, isActive: true, disabledAt: null },
      select: {
        id: true,
        sector: true,
        manufacturer: true,
        model: true,
        capacity: true,
        tag: true,
        serialNumber: true,
      },
    });
    const byId = new Map(equipments.map((equipment) => [equipment.id, equipment]));
    if (byId.size !== uniqueIds.length) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_EQUIPMENT_INVALID,
        'Todo equipamento inspecionado precisa estar ativo e pertencer ao cliente do atendimento',
        HttpStatus.BAD_REQUEST,
      );
    }
    return items.map((item, position) => {
      const equipment = byId.get(item.equipmentId)!;
      return {
        equipmentId: item.equipmentId,
        position,
        // O setor do relatório vem do cadastro do equipamento; o valor enviado
        // (histórico/manual) é apenas fallback quando o equipamento não tem setor.
        sector: equipment.sector?.trim() || item.sector?.trim() || 'Não informado',
        brandSnapshot: equipment.manufacturer?.trim() || item.manufacturer?.trim() || null,
        modelSnapshot: equipment.model?.trim() || item.model?.trim() || null,
        capacitySnapshot: equipment.capacity?.trim() || item.capacity?.trim() || null,
        tagSnapshot: equipment.tag,
        serialSnapshot: equipment.serialNumber,
        systemTypeSnapshot: item.systemType || null,
        currentSituationSnapshot: item.currentSituation || null,
      };
    });
  }

  private async completeMissingEquipmentProfilesTx(
    tx: Prisma.TransactionClient,
    operationId: string,
    items: CreateOperationDto['inspectedEquipments'],
    actor: AuthenticatedUser,
    context: OperationAuditContext,
  ): Promise<void> {
    for (const item of items ?? []) {
      const fields = [
        ['manufacturer', item.manufacturer],
        ['model', item.model],
        ['capacity', item.capacity],
      ] as const;
      const completedFields: string[] = [];
      for (const [field, rawValue] of fields) {
        const value = rawValue?.trim();
        if (!value) continue;
        const updated = await tx.equipment.updateMany({
          where: {
            id: item.equipmentId,
            OR: [{ [field]: null }, { [field]: '' }],
          },
          data: { [field]: value },
        });
        if (updated.count === 1) completedFields.push(field);
      }
      if (completedFields.length > 0) {
        await tx.auditLog.create({
          data: this.audit(
            'EQUIPMENT_PROFILE_COMPLETED_FROM_OPERATION',
            'equipment',
            actor,
            context,
            {
              operationId,
              equipmentId: item.equipmentId,
              changedFields: completedFields,
            },
          ),
        });
      }
    }
  }

  private async validateChecklistEquipments(
    customerId: string,
    items?: Array<{ equipmentId?: string }>,
  ): Promise<void> {
    const ids = [...new Set((items ?? []).map((item) => item.equipmentId).filter(Boolean))] as string[];
    if (ids.length === 0) return;
    const count = await this.prisma.equipment.count({
      where: { id: { in: ids }, customerId, isActive: true, disabledAt: null },
    });
    if (count !== ids.length) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_EQUIPMENT_INVALID,
        'Todo equipamento do checklist precisa estar ativo e pertencer ao cliente do atendimento',
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  private decodePhoto(input: OperationPhotoInputDto): DecodedPhoto {
    return decodeOperationPhoto(input);
  }

  private normalizeSignatureData(value?: string): string | null {
    if (!value) return null;
    const dataUrl = value.trim();
    const match = /^data:(image\/png|image\/jpeg);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
    if (!match)
      throw new ApplicationException(
        ERROR_CODES.OPERATION_PHOTO_INVALID,
        'A assinatura precisa ser PNG ou JPEG',
        HttpStatus.BAD_REQUEST,
      );

    const mimeType = match[1].toLowerCase();
    if (!OPERATION_SIGNATURE_MIME_TYPES.includes(mimeType as never))
      throw new ApplicationException(
        ERROR_CODES.OPERATION_PHOTO_INVALID,
        'Formato de imagem não permitido para a assinatura',
        HttpStatus.BAD_REQUEST,
      );

    const base64 = match[2].replace(/\s/g, '');
    const buffer = Buffer.from(base64, 'base64');
    if (buffer.length === 0 || buffer.length > MAX_OPERATION_SIGNATURE_SIZE_BYTES)
      throw new ApplicationException(
        ERROR_CODES.OPERATION_PHOTO_INVALID,
        'A assinatura está vazia ou ultrapassa 2 MiB',
        HttpStatus.BAD_REQUEST,
      );
    if (!this.isValidSignatureBinary(buffer, mimeType))
      throw new ApplicationException(
        ERROR_CODES.OPERATION_PHOTO_INVALID,
        'A imagem da assinatura é inválida',
        HttpStatus.BAD_REQUEST,
      );

    return `data:${mimeType};base64,${buffer.toString('base64')}`;
  }

  private isValidSignatureBinary(buffer: Buffer, mimeType: string): boolean {
    if (mimeType === 'image/png') {
      return buffer
        .subarray(0, 8)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }
    if (mimeType === 'image/jpeg') {
      return (
        buffer[0] === 0xff &&
        buffer[1] === 0xd8 &&
        buffer[buffer.length - 2] === 0xff &&
        buffer[buffer.length - 1] === 0xd9
      );
    }
    return false;
  }

  private async validateRelations(
    customerId: string,
    addressId?: string,
    equipmentId?: string,
  ): Promise<void> {
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: { id: true, pendingReview: true, registrationInviteId: true },
    });
    if (!customer)
      throw new ApplicationException(
        ERROR_CODES.CUSTOMER_NOT_FOUND,
        'Cliente não encontrado',
        HttpStatus.NOT_FOUND,
      );
    if (customer.pendingReview && customer.registrationInviteId) {
      throw new ApplicationException(
        ERROR_CODES.CUSTOMER_APPROVAL_REQUIRED,
        'Aprove o cadastro do cliente antes de iniciar o atendimento.',
        HttpStatus.CONFLICT,
      );
    }
    if (addressId) {
      const address = await this.prisma.customerAddress.findFirst({
        where: { id: addressId, customerId },
        select: { id: true },
      });
      if (!address)
        throw new ApplicationException(
          ERROR_CODES.VALIDATION_ERROR,
          'O endereço não pertence ao cliente selecionado',
          HttpStatus.BAD_REQUEST,
        );
    }
    if (equipmentId) {
      const equipment = await this.prisma.equipment.findFirst({
        where: { id: equipmentId, customerId },
        select: { id: true },
      });
      if (!equipment)
        throw new ApplicationException(
          ERROR_CODES.VALIDATION_ERROR,
          'O equipamento não pertence ao cliente selecionado',
          HttpStatus.BAD_REQUEST,
        );
    }
  }

  private async resolveOperatorAssignment(
    requestedOperatorId: string | undefined,
    actor: AuthenticatedUser,
  ): Promise<OperationAssignment> {
    if (!requestedOperatorId) {
      return { operatorId: actor.id, delegated: false };
    }

    if (actor.role === Role.OPERATOR) {
      return { operatorId: actor.id, delegated: false, ignoredOperatorId: requestedOperatorId };
    }

    if (actor.role !== Role.OWNER && actor.role !== Role.MANAGER) {
      throw new ApplicationException(
        ERROR_CODES.FORBIDDEN,
        'Somente owner e gestor podem delegar atendimentos',
        HttpStatus.FORBIDDEN,
      );
    }

    const operator = await this.prisma.user.findUnique({
      where: { id: requestedOperatorId },
      select: { id: true, role: true, isActive: true, disabledAt: true },
    });
    if (!operator || !operator.isActive || operator.disabledAt) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_OPERATOR_INVALID,
        'O operador atribuído precisa existir e estar ativo',
        HttpStatus.BAD_REQUEST,
      );
    }
    if (
      operator.role !== Role.OWNER &&
      operator.role !== Role.MANAGER &&
      operator.role !== Role.OPERATOR
    ) {
      throw new ApplicationException(
        ERROR_CODES.OPERATION_OPERATOR_INVALID,
        'O operador atribuído precisa ter perfil operacional',
        HttpStatus.BAD_REQUEST,
      );
    }

    return { operatorId: operator.id, delegated: operator.id !== actor.id };
  }

  private async operationOrThrow(id: string): Promise<unknown> {
    const operation = await this.prisma.operation.findUnique({
      where: { id },
      include: OPERATION_INCLUDE,
    });
    if (!operation)
      throw new ApplicationException(
        ERROR_CODES.OPERATION_NOT_FOUND,
        'Atendimento não encontrado',
        HttpStatus.NOT_FOUND,
      );
    const { signatureData: privateSignature, assignments, ...safeOperation } = operation;
    const primaryAssignment = assignments?.find((item) => item.isPrimary) ?? null;
    const auxiliaryAssignments = assignments?.filter((item) => !item.isPrimary) ?? [];
    return {
      ...safeOperation,
      ...(assignments ? { assignment: primaryAssignment, auxiliaryAssignments } : {}),
      signatureCaptured: Boolean(privateSignature),
    };
  }

  private async syncAssignmentStatusTx(
    tx: Prisma.TransactionClient,
    operationId: string,
    operationStatus: OperationStatus,
    actorId: string,
  ): Promise<void> {
    const targetStatus =
      operationStatus === OperationStatus.IN_PROGRESS
        ? AssignmentStatus.STARTED
        : operationStatus === OperationStatus.REVIEW || operationStatus === OperationStatus.COMPLETED
          ? AssignmentStatus.COMPLETED
          : operationStatus === OperationStatus.CANCELED
            ? AssignmentStatus.CANCELED
            : AssignmentStatus.ASSIGNED;
    // O andamento da operação vale para a equipe toda: o auxiliar executa junto
    // do responsável, e é o status do assignment dele que alimenta as métricas
    // em Técnicos de Campo (antes só o primário era atualizado, então o auxiliar
    // nunca contabilizava a conclusão). Quem recusou ou teve a atribuição
    // cancelada fica de fora; a reativação (ASSIGNED) segue só no primário.
    const crew: Prisma.AssignmentWhereInput =
      targetStatus === AssignmentStatus.CANCELED
        ? {}
        : targetStatus === AssignmentStatus.ASSIGNED
          ? { isPrimary: true }
          : {
              OR: [
                { isPrimary: true },
                { status: { notIn: [AssignmentStatus.REJECTED, AssignmentStatus.CANCELED] } },
              ],
            };
    const assignments = await tx.assignment.findMany({
      where: { operationId, ...crew, status: { not: targetStatus } },
      select: { id: true, status: true },
    });
    const now = new Date();
    const event =
      targetStatus === AssignmentStatus.STARTED
        ? AssignmentEventType.STARTED
        : targetStatus === AssignmentStatus.COMPLETED
          ? AssignmentEventType.COMPLETED
          : targetStatus === AssignmentStatus.CANCELED
            ? AssignmentEventType.CANCELED
            : AssignmentEventType.ASSIGNED;
    for (const assignment of assignments) {
      await tx.assignment.update({
        where: { id: assignment.id },
        data: {
          status: targetStatus,
          ...(targetStatus === AssignmentStatus.ASSIGNED
            ? {
                assignedAt: now,
                acceptedAt: null,
                startedAt: null,
                completedAt: null,
                canceledAt: null,
                rejectedAt: null,
                rejectionReason: null,
              }
            : {}),
          ...(targetStatus === AssignmentStatus.STARTED
            ? { acceptedAt: now, startedAt: now, completedAt: null, canceledAt: null }
            : {}),
          ...(targetStatus === AssignmentStatus.COMPLETED
            ? { completedAt: now, canceledAt: null }
            : {}),
          ...(targetStatus === AssignmentStatus.CANCELED ? { canceledAt: now } : {}),
        },
      });
      await tx.assignmentHistory.create({
        data: {
          assignmentId: assignment.id,
          operationId,
          event,
          actorId,
          previousStatus: assignment.status,
          newStatus: targetStatus,
          notes: 'Status sincronizado pela edição administrativa da operação',
        },
      });
    }
  }

  private async photoOrThrow(photoId: string): Promise<{ id: string; operationId: string; storageKey: string; caption: string | null }> {
    const photo = await this.prisma.operationPhoto.findUnique({ where: { id: photoId } });
    if (!photo) {
      throw new ApplicationException(ERROR_CODES.OPERATION_PHOTO_NOT_FOUND, 'Foto do atendimento não encontrada', HttpStatus.NOT_FOUND);
    }
    return photo;
  }

  private assertPhotoManagement(actor: AuthenticatedUser): void {
    if (actor.role !== Role.OWNER && actor.role !== Role.MANAGER) {
      throw new ApplicationException(ERROR_CODES.FORBIDDEN, 'Somente owner e gestor podem gerenciar evidências do histórico', HttpStatus.FORBIDDEN);
    }
  }

  private async createFieldEquipmentsTx(
    tx: Prisma.TransactionClient,
    customerId: string,
    addressId: string | null,
    drafts: OperationFieldEquipmentDto[],
    actor: AuthenticatedUser,
    context: OperationAuditContext,
    operationId: string | null = null,
  ): Promise<FieldEquipmentRecord[]> {
    const catalogIds = [...new Set(drafts.map((item) => item.equipmentTypeCatalogId))];
    const catalogs = catalogIds.length
      ? await tx.technicalCatalog.findMany({
          where: {
            id: { in: catalogIds },
            type: TechnicalCatalogType.EQUIPMENT_TYPE,
            active: true,
            deletedAt: null,
          },
          select: { id: true, title: true, tags: true },
        })
      : [];
    const catalogById = new Map(catalogs.map((item) => [item.id, item]));
    if (catalogs.length !== catalogIds.length) {
      throw new ApplicationException(
        ERROR_CODES.TECHNICAL_CATALOG_NOT_FOUND,
        'Um dos tipos de equipamento não está disponível',
        HttpStatus.BAD_REQUEST,
      );
    }

    const created: FieldEquipmentRecord[] = [];
    for (const item of drafts) {
      const catalog = catalogById.get(item.equipmentTypeCatalogId)!;
      const qrToken = randomUUID();
      const manufacturer = item.manufacturer?.trim() || null;
      const model = item.model?.trim() || null;
      const equipment = await tx.equipment.create({
        data: {
          customerId: customerId,
          addressId: addressId,
          equipmentTypeCatalogId: catalog.id,
          type: this.equipmentTypeFromTags(catalog.tags),
          status: EquipmentStatus.ACTIVE,
          name: ([manufacturer, model].filter(Boolean).join(' ') || catalog.title).slice(0, 180),
          sector: item.sector?.trim() || null,
          tag: item.tag?.trim() || null,
          manufacturer,
          model,
          serialNumber: item.serialNumber?.trim() || null,
          capacity: item.capacity?.trim() || null,
          voltage: item.voltage?.trim() || null,
          observations: item.observations?.trim() || null,
          qrToken,
          qrCode: `equipment:${qrToken}`,
        },
        select: {
          id: true,
          sector: true,
          manufacturer: true,
          model: true,
          capacity: true,
          tag: true,
          serialNumber: true,
          type: true,
        },
      });
      created.push(equipment);
      await tx.auditLog.create({
        data: this.audit('EQUIPMENT_CREATED', 'EQUIPMENT', actor, context, {
          equipmentId: equipment.id,
          customerId: customerId,
          operationId,
          source: 'FIELD_OPERATION',
        }),
      });
    }

    return created;
  }

  private async markDocumentsChangedTx(
    tx: Prisma.TransactionClient,
    operationId: string,
    actor: AuthenticatedUser,
    changedFields: string[],
  ): Promise<void> {
    const affectedDocuments = await tx.operationDocument.findMany({
      where: { operationId, submittedAt: { not: null } },
      select: { id: true, renderedAt: true },
    });
    for (const document of affectedDocuments) {
      const editorialStatus = document.renderedAt ? 'STALE' : 'PENDING';
      const revisioned = await tx.operationDocument.update({
        where: { id: document.id },
        data: { editorialStatus, revision: { increment: 1 } },
        select: { revision: true },
      });
      await tx.documentRevision.create({
        data: {
          documentId: document.id,
          revision: revisioned.revision,
          action: document.renderedAt ? DocumentRevisionAction.MARKED_STALE : DocumentRevisionAction.REVIEW_UPDATED,
          origin: actor.role === Role.OPERATOR ? DocumentHandoffOrigin.OPERATOR : DocumentHandoffOrigin.PLATFORM,
          actorId: actor.id,
          changedFields,
          snapshot: { editorialStatus, operationId },
        },
      });
    }
  }

  private audit(
    action: string,
    resource: string,
    actor: AuthenticatedUser,
    context: OperationAuditContext,
    metadata: Record<string, unknown>,
  ): Prisma.AuditLogUncheckedCreateInput {
    return {
      action,
      resource,
      actor: actor.id,
      metadata: {
        requestId: context.requestId,
        ip: context.ip,
        userAgent: context.userAgent,
        ...metadata,
      },
    };
  }
}
