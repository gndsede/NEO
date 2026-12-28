import { Router, type Request } from "express";
import {
  DocumentStatus,
  RequirementCollectionStatus,
} from "@prisma/client";
import type { EffectiveRequirementStatus, Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma.js";
import { asyncHandler } from "../../middleware/async-handler.js";
import { authenticate, requireCapability } from "../../middleware/auth.js";
import {
  contractorScopeWhere,
  scopeFromRequest,
  workerScopeWhere,
} from "../../lib/scope.js";
import {
  reportAccess,
  reportCompliance,
  reportContractorPending,
  reportWorkers,
} from "./report.export.js";
import { auditContext, recordAudit } from "../../lib/audit.js";
import { cache } from "../../lib/cache.js";
import { complianceCachePrefix } from "./report.cache.js";

const router = Router();
router.use(authenticate);

function emptyStatus() {
  return {
    [RequirementCollectionStatus.NOT_SENT]: 0,
    [RequirementCollectionStatus.PENDING_APPROVAL]: 0,
    [RequirementCollectionStatus.APPROVED]: 0,
    [RequirementCollectionStatus.REJECTED]: 0,
    [RequirementCollectionStatus.NOT_APPLICABLE]: 0,
  } as Record<string, number>;
}

/**
 * Documentos sem exigência vinculada (anexados avulsos ou no cadastro sem
 * casar com nenhum item) não mexem no status de exigência — reprová-los não
 * aparecia no painel. Conta o último documento de cada (dono, tipo) que está
 * REJEITADO: se depois houve reenvio, a reprovação deixou de estar em aberto.
 */
function countOpenUnlinkedRejections(
  docs: Array<{ ownerId: string | null; type: string; status: DocumentStatus }>,
) {
  const latest = new Map<string, DocumentStatus>();
  for (const d of docs) {
    const key = `${d.ownerId}:${d.type}`;
    if (!latest.has(key)) latest.set(key, d.status);
  }
  let n = 0;
  for (const s of latest.values()) if (s === DocumentStatus.REJEITADO) n++;
  return n;
}

function statusToChart(status: Record<string, number>) {
  return [
    { key: "nao_encaminhados", label: "Faltam registros", value: status.NOT_SENT },
    { key: "pendentes_aprovacao", label: "Aguardando avaliação", value: status.PENDING_APPROVAL },
    { key: "aprovados", label: "Aprovados", value: status.APPROVED },
    { key: "rejeitados", label: "Reprovados", value: status.REJECTED },
    { key: "na", label: "N/A", value: status.NOT_APPLICABLE },
  ];
}

router.get(
  "/compliance-overview",
  asyncHandler(async (req, res) => {
    const scope = scopeFromRequest(req);
    const companyIdValue = scope.companyId;
    const workerScope = workerScopeWhere(scope);
    const contractorScope = contractorScopeWhere(scope);

    // Agregação pesada (vários groupBy/count) — cache curto de 20s por
    // combinação de tenant+escopo de obra/fornecedor, evita recomputar a
    // cada carregamento do dashboard de compliance.
    const cacheKey = `${complianceCachePrefix(companyIdValue)}${scope.activeObraId ?? "all"}:${scope.allObrasAccess}:${scope.contractorId ?? "none"}`;
    const payload = await cache.wrap(cacheKey, 20_000, async () => {
      const [
      workerStatusGroups,
      contractorStatusGroups,
      workersCount,
      contractorsCount,
      topWorkerReqGroups,
      topContractorReqGroups,
      pendingWorkerDocs,
      pendingContractorDocs,
      unlinkedWorkerDocs,
      unlinkedContractorDocs,
    ] = await Promise.all([
      prisma.workerRequirementItem.groupBy({
        by: ["status"],
        where: { companyId: companyIdValue, worker: workerScope },
        _count: { _all: true },
      }),
      prisma.contractorRequirementItem.groupBy({
        by: ["status"],
        where: { companyId: companyIdValue, contractor: contractorScope },
        _count: { _all: true },
      }),
      prisma.worker.count({ where: workerScope }),
      prisma.contractor.count({ where: contractorScope }),
      // Top registros pendentes de colaboradores (faltando, aguardando ou reprovados).
      prisma.workerRequirementItem.groupBy({
        by: ["name", "documentType"],
        where: {
          companyId: companyIdValue,
          worker: workerScope,
          status: {
            in: [
              RequirementCollectionStatus.NOT_SENT,
              RequirementCollectionStatus.PENDING_APPROVAL,
              RequirementCollectionStatus.REJECTED,
            ],
          },
        },
        _count: { _all: true },
        orderBy: { _count: { name: "desc" } },
        take: 5,
      }),
      // Top fornecedores com pendências.
      prisma.contractorRequirementItem.groupBy({
        by: ["contractorId"],
        where: {
          companyId: companyIdValue,
          contractor: contractorScope,
          status: {
            in: [
              RequirementCollectionStatus.NOT_SENT,
              RequirementCollectionStatus.PENDING_APPROVAL,
              RequirementCollectionStatus.REJECTED,
            ],
          },
        },
        _count: { _all: true },
        orderBy: { _count: { contractorId: "desc" } },
        take: 5,
      }),
      // Documentos aguardando avaliação — fonte de verdade alinhada com /documentos/pendentes.
      // Selecionamos só o vínculo com a exigência para deduplicar em memória:
      // reenvios antes da revisão geram mais de um Document PENDENTE para o
      // mesmo item, e cada item só deve contar 1 vez (documentos avulsos,
      // sem item vinculado, continuam contando cada um individualmente).
      prisma.document.findMany({
        where: {
          companyId: companyIdValue,
          status: DocumentStatus.PENDENTE,
          ownerType: "WORKER",
          worker: workerScope,
        },
        select: { id: true, workerRequirementItemId: true },
      }),
      prisma.document.findMany({
        where: {
          companyId: companyIdValue,
          status: DocumentStatus.PENDENTE,
          ownerType: "CONTRACTOR",
          contractor: contractorScope,
        },
        select: { id: true, contractorRequirementItemId: true },
      }),
      // Documentos sem exigência vinculada (mais recente primeiro).
      prisma.document.findMany({
        where: {
          companyId: companyIdValue,
          ownerType: "WORKER",
          workerRequirementItemId: null,
          worker: workerScope,
        },
        select: { workerId: true, type: true, status: true },
        orderBy: { createdAt: "desc" },
      }),
      prisma.document.findMany({
        where: {
          companyId: companyIdValue,
          ownerType: "CONTRACTOR",
          contractorRequirementItemId: null,
          contractor: contractorScope,
        },
        select: { contractorId: true, type: true, status: true },
        orderBy: { createdAt: "desc" },
      }),
    ]);

    const countDistinctPending = (
      docs: Array<{ id: string; workerRequirementItemId?: string | null; contractorRequirementItemId?: string | null }>,
    ) =>
      new Set(
        docs.map((d) => d.workerRequirementItemId ?? d.contractorRequirementItemId ?? d.id),
      ).size;

    const workerStatus = workerStatusGroups.reduce((acc, g) => {
      acc[g.status] = (acc[g.status] ?? 0) + g._count._all;
      return acc;
    }, emptyStatus());

    const contractorStatus = contractorStatusGroups.reduce((acc, g) => {
      acc[g.status] = (acc[g.status] ?? 0) + g._count._all;
      return acc;
    }, emptyStatus());

    // "Aguardando avaliação" reflete documentos PENDENTE (não só exigências vinculadas).
    workerStatus.PENDING_APPROVAL = countDistinctPending(pendingWorkerDocs);
    contractorStatus.PENDING_APPROVAL = countDistinctPending(pendingContractorDocs);
    // Reprovados = exigências reprovadas + reprovações em aberto de documentos
    // sem exigência vinculada.
    workerStatus.REJECTED += countOpenUnlinkedRejections(
      unlinkedWorkerDocs.map((d) => ({ ownerId: d.workerId, type: d.type, status: d.status })),
    );
    contractorStatus.REJECTED += countOpenUnlinkedRejections(
      unlinkedContractorDocs.map((d) => ({ ownerId: d.contractorId, type: d.type, status: d.status })),
    );

    const totals = emptyStatus();
    for (const key of Object.keys(totals)) {
      totals[key] = (workerStatus[key] ?? 0) + (contractorStatus[key] ?? 0);
    }

    // Resolve nomes dos fornecedores do top.
    const contractorIds = topContractorReqGroups.map((g) => g.contractorId);
    const contractorNames = contractorIds.length
      ? await prisma.contractor.findMany({
          where: { id: { in: contractorIds } },
          select: { id: true, name: true },
        })
      : [];
    const nameById = new Map(contractorNames.map((c) => [c.id, c.name]));

    const sum = (s: Record<string, number>) =>
      Object.values(s).reduce((a, b) => a + b, 0);

      return {
        summary: { workers: workersCount, contractors: contractorsCount },
        workers: {
          total: workersCount,
          totalRegistros: sum(workerStatus),
          pendentes: workerStatus.NOT_SENT + workerStatus.PENDING_APPROVAL + workerStatus.REJECTED,
          status: workerStatus,
          chart: statusToChart(workerStatus),
        },
        contractors: {
          total: contractorsCount,
          totalRegistros: sum(contractorStatus),
          pendentes: contractorStatus.NOT_SENT + contractorStatus.PENDING_APPROVAL + contractorStatus.REJECTED,
          status: contractorStatus,
          chart: statusToChart(contractorStatus),
        },
        topWorkerRequirements: topWorkerReqGroups.map((g) => ({
          name: g.name,
          documentType: g.documentType,
          count: g._count._all,
        })),
        topPendingContractors: topContractorReqGroups.map((g) => ({
          name: nameById.get(g.contractorId) ?? "—",
          count: g._count._all,
        })),
        requirementStatus: totals,
        chart: statusToChart(totals),
      };
    });

    res.json(payload);
  }),
);

// ---------------------------------------------------------------------------
// Notificações do painel: GET /reports/document-activity
// Últimas avaliações (aprovado/reprovado) + reprovações ainda sem reenvio.
// Derivado de Document.reviewedAt — não há tabela de notificação separada.
// ---------------------------------------------------------------------------

router.get(
  "/document-activity",
  asyncHandler(async (req, res) => {
    const scope = scopeFromRequest(req);
    const limit = Math.min(Math.max(Number(req.query.limit) || 15, 1), 50);

    const where: Prisma.DocumentWhereInput = {
      companyId: scope.companyId,
      OR: [
        { worker: workerScopeWhere(scope) },
        { contractor: contractorScopeWhere(scope) },
      ],
      status: { in: [DocumentStatus.APROVADO, DocumentStatus.REJEITADO] },
      reviewedAt: { not: null },
      ...(scope.allowedDocumentTypes
        ? { type: { in: scope.allowedDocumentTypes } }
        : {}),
    };

    const select = {
      id: true,
      status: true,
      type: true,
      title: true,
      ownerType: true,
      reviewedAt: true,
      rejectionReason: true,
      createdAt: true,
      workerId: true,
      contractorId: true,
      reviewedBy: { select: { name: true } },
      worker: { select: { id: true, fullName: true } },
      contractor: { select: { id: true, name: true } },
      workerRequirementItem: { select: { name: true, status: true, latestDocumentId: true } },
      contractorRequirementItem: { select: { name: true, status: true, latestDocumentId: true } },
    } satisfies Prisma.DocumentSelect;

    const [recent, rejected] = await Promise.all([
      prisma.document.findMany({
        where,
        select,
        orderBy: { reviewedAt: "desc" },
        take: limit,
      }),
      // Reprovações candidatas a "em aberto" — filtradas abaixo.
      prisma.document.findMany({
        where: { ...where, status: DocumentStatus.REJEITADO },
        select,
        orderBy: { reviewedAt: "desc" },
        take: 200,
      }),
    ]);

    // Uma reprovação deixa de estar em aberto quando houve reenvio: com
    // exigência vinculada, o item saiu de REJECTED ou aponta para outro
    // documento; sem vínculo, existe documento mais novo do mesmo dono e tipo.
    const unlinked = rejected.filter(
      (d) => !d.workerRequirementItem && !d.contractorRequirementItem,
    );
    const newer = unlinked.length
      ? await prisma.document.findMany({
          where: {
            companyId: scope.companyId,
            OR: unlinked.map((d) => ({
              type: d.type,
              workerId: d.workerId,
              contractorId: d.contractorId,
              createdAt: { gt: d.createdAt },
            })),
          },
          select: { type: true, workerId: true, contractorId: true, createdAt: true },
        })
      : [];

    type Row = (typeof recent)[number];
    const isResolved = (d: Row) => {
      const item = d.workerRequirementItem ?? d.contractorRequirementItem;
      if (item) {
        return (
          item.status !== RequirementCollectionStatus.REJECTED ||
          item.latestDocumentId !== d.id
        );
      }
      return newer.some(
        (n) =>
          n.type === d.type &&
          n.workerId === d.workerId &&
          n.contractorId === d.contractorId &&
          n.createdAt > d.createdAt,
      );
    };

    const toEvent = (d: Row) => {
      const item = d.workerRequirementItem ?? d.contractorRequirementItem;
      return {
        id: d.id,
        status: d.status,
        documentName: item?.name ?? d.title ?? d.type,
        documentType: d.type,
        reviewedAt: d.reviewedAt,
        reviewedBy: d.reviewedBy?.name ?? null,
        rejectionReason: d.rejectionReason,
        owner: d.worker
          ? { kind: "WORKER" as const, id: d.worker.id, name: d.worker.fullName }
          : d.contractor
            ? { kind: "CONTRACTOR" as const, id: d.contractor.id, name: d.contractor.name }
            : null,
        resolved: d.status === DocumentStatus.REJEITADO ? isResolved(d) : true,
      };
    };

    const openRejections = rejected.filter((d) => !isResolved(d)).map(toEvent);

    res.json({
      recent: recent.map(toEvent),
      openRejections,
    });
  }),
);

// ---------------------------------------------------------------------------
// Exportação: GET /reports/export/:tipo?format=xlsx|pdf
// ---------------------------------------------------------------------------

function parseFormat(req: Request): "xlsx" | "pdf" {
  const f = String(req.query.format ?? "xlsx").toLowerCase();
  return f === "pdf" ? "pdf" : "xlsx";
}

const VALID_ES = new Set([
  "EM_FALTA", "AGUARDANDO", "REPROVADO", "VIGENTE", "PROX_VENCIMENTO", "VENCIDO", "NA",
]);

function parseEffectiveStatus(raw: unknown): EffectiveRequirementStatus[] | undefined {
  if (!raw) return undefined;
  const arr = Array.isArray(raw) ? raw : String(raw).split(",");
  const valid = arr.map((v) => String(v).trim()).filter((v) => VALID_ES.has(v));
  return valid.length ? (valid as EffectiveRequirementStatus[]) : undefined;
}

// Exports decriptam e revelam CPF/RG completos — exigem permissão dedicada
// (não a permissão básica de dashboard), concedida só a perfis administrativos.
// Cada exportação é registrada na trilha de auditoria: quem, quando, filtros
// e formato (LGPD Art. 37/46; OWASP API5:2023; ISO 27001 A.5.15/A.8.15).
const canExport = requireCapability("relatorios.export_pii");

router.get(
  "/export/workers",
  canExport,
  asyncHandler(async (req, res) => {
    const scope = scopeFromRequest(req);
    const filters = {
      contractorId: req.query.contractorId ? String(req.query.contractorId) : undefined,
      status: req.query.status ? String(req.query.status) : undefined,
    };
    const format = parseFormat(req);
    await recordAudit({
      ...auditContext(req),
      action: "EXPORT_WORKERS_PII",
      entityType: "report",
      meta: { format, filters },
    });
    await reportWorkers(scope, filters, format, res);
  }),
);

router.get(
  "/export/compliance",
  canExport,
  asyncHandler(async (req, res) => {
    const scope = scopeFromRequest(req);
    const filters = {
      contractorId: req.query.contractorId ? String(req.query.contractorId) : undefined,
      effectiveStatus: parseEffectiveStatus(req.query.effectiveStatus),
    };
    const format = parseFormat(req);
    await recordAudit({
      ...auditContext(req),
      action: "EXPORT_COMPLIANCE_PII",
      entityType: "report",
      meta: { format, filters },
    });
    await reportCompliance(scope, filters, format, res);
  }),
);

router.get(
  "/export/access",
  canExport,
  asyncHandler(async (req, res) => {
    const scope = scopeFromRequest(req);
    const from = req.query.from ? new Date(String(req.query.from)) : undefined;
    const to = req.query.to ? new Date(String(req.query.to)) : undefined;
    const filters = {
      from: from && !Number.isNaN(from.getTime()) ? from : undefined,
      to: to && !Number.isNaN(to.getTime()) ? to : undefined,
      obraId: req.query.obraId ? String(req.query.obraId) : undefined,
    };
    const format = parseFormat(req);
    await recordAudit({
      ...auditContext(req),
      action: "EXPORT_ACCESS_PII",
      entityType: "report",
      meta: { format, filters },
    });
    await reportAccess(scope, filters, format, res);
  }),
);

router.get(
  "/export/contractor-pending",
  canExport,
  asyncHandler(async (req, res) => {
    const scope = scopeFromRequest(req);
    const filters = {
      obraId: req.query.obraId ? String(req.query.obraId) : undefined,
    };
    const format = parseFormat(req);
    await recordAudit({
      ...auditContext(req),
      action: "EXPORT_CONTRACTOR_PENDING",
      entityType: "report",
      meta: { format, filters },
    });
    await reportContractorPending(scope, filters, format, res);
  }),
);

export const reportRoutes = router;
