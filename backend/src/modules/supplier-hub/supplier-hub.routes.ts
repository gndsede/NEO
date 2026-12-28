import { Router } from "express";
import { prisma } from "../../lib/prisma.js";
import { Forbidden, NotFound } from "../../lib/errors.js";
import { scopeFromRequest } from "../../lib/scope.js";
import { asyncHandler } from "../../middleware/async-handler.js";
import { authenticate } from "../../middleware/auth.js";
import { computeEffectiveStatus } from "../requirements/requirement-status.js";

/**
 * Hub do Fornecedor — visão única do usuário de perfil SUPPLIER sobre a
 * própria empresa: documentos da empresa e de cada colaborador vinculado.
 *
 * Somente leitura. O escopo vem do `contractorId` do usuário (lido do banco
 * em buildAuthUser), nunca de parâmetro da requisição.
 */
const router = Router();
router.use(authenticate);

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const scope = scopeFromRequest(req);
    if (scope.profile !== "SUPPLIER" || !scope.contractorId) {
      throw Forbidden("O Hub do Fornecedor é exclusivo de usuários fornecedores.");
    }

    const contractor = await prisma.contractor.findFirst({
      where: { id: scope.contractorId, companyId: scope.companyId },
      select: {
        id: true,
        name: true,
        legalName: true,
        cnpj: true,
        active: true,
        type: { select: { name: true } },
        obra: { select: { id: true, name: true, code: true } },
        requirementItems: {
          orderBy: { name: "asc" },
          select: {
            id: true,
            name: true,
            documentType: true,
            frequency: true,
            status: true,
            naReason: true,
            latestDocument: { select: { expiresAt: true, rejectionReason: true } },
          },
        },
      },
    });
    if (!contractor) throw NotFound("Empresa do fornecedor não encontrada.");

    const assignments = await prisma.workerAssignment.findMany({
      where: {
        companyId: scope.companyId,
        contractorId: contractor.id,
        obraId: contractor.obra.id,
      },
      orderBy: { worker: { fullName: "asc" } },
      select: {
        id: true,
        role: true,
        status: true,
        phase: true,
        worker: { select: { id: true, fullName: true } },
        requirementItems: {
          orderBy: [{ phase: "asc" }, { name: "asc" }],
          select: {
            id: true,
            name: true,
            documentType: true,
            frequency: true,
            phase: true,
            status: true,
            expiresAt: true,
            dueDate: true,
            naReason: true,
            latestDocument: { select: { rejectionReason: true } },
          },
        },
      },
    });

    const { requirementItems, ...company } = contractor;

    res.json({
      generatedAt: new Date().toISOString(),
      contractor: company,
      // Item de fornecedor não persiste effectiveStatus (o de colaborador sim).
      companyDocuments: requirementItems.map((it) => ({
        id: it.id,
        name: it.name,
        documentType: it.documentType,
        frequency: it.frequency,
        status: computeEffectiveStatus(it.status, it.latestDocument?.expiresAt ?? null),
        expiresAt: it.latestDocument?.expiresAt ?? null,
        rejectionReason: it.latestDocument?.rejectionReason ?? null,
        naReason: it.naReason,
      })),
      workers: assignments.map((a) => ({
        assignmentId: a.id,
        workerId: a.worker.id,
        name: a.worker.fullName,
        role: a.role,
        status: a.status,
        phase: a.phase,
        documents: a.requirementItems.map((it) => ({
          id: it.id,
          name: it.name,
          documentType: it.documentType,
          frequency: it.frequency,
          phase: it.phase,
          // Recalcula na hora: a coluna persistida só é atualizada pelo job
          // diário, e o fornecedor precisa ver o vencimento de hoje.
          status: computeEffectiveStatus(it.status, it.expiresAt),
          expiresAt: it.expiresAt,
          dueDate: it.dueDate,
          rejectionReason: it.latestDocument?.rejectionReason ?? null,
          naReason: it.naReason,
        })),
      })),
    });
  }),
);

export const supplierHubRoutes = router;
