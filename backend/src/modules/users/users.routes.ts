import { randomBytes } from "node:crypto";
import { Router, type Request } from "express";
import { z } from "zod";
import { Prisma, UserProfile } from "@prisma/client";
import { prisma } from "../../lib/prisma.js";
import { asyncHandler } from "../../middleware/async-handler.js";
import { authenticate, requireCapability } from "../../middleware/auth.js";
import { BadRequest, NotFound, Unauthorized } from "../../lib/errors.js";
import {
  ALL_PERMISSION_KEYS,
  PERMISSION_CATALOG,
  normalizePermissions,
  type PermissionKey,
} from "../../lib/permissions.js";
import { hashPassword } from "../../lib/password.js";
import { sendUserInviteEmail } from "../../lib/invite-email.js";
import { env } from "../../config/env.js";
import { auditContext, recordAudit } from "../../lib/audit.js";

const router = Router();
router.use(authenticate);

const INVITE_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 dias

function companyId(req: Request): string {
  if (!req.user) throw Unauthorized();
  return req.user.companyId;
}

const permissionsSchema = z.array(z.string()).optional();

const createSchema = z.object({
  name: z.string().trim().min(2),
  email: z.string().trim().email(),
  // Sem senha: o usuário recebe um convite por e-mail para defini-la (fluxo
  // padrão). Uma senha só é aceita aqui para os poucos casos em que o admin
  // precisa definir o acesso na hora (ex.: sem e-mail configurado no tenant).
  password: z.string().min(8, "Senha deve ter ao menos 8 caracteres").optional(),
  profile: z.nativeEnum(UserProfile).default(UserProfile.USER),
  contractorId: z.string().optional(),
  obraIds: z.array(z.string().min(1)).optional(),
  /// Se true, o usuário enxerga todas as obras automaticamente (inclusive
  /// futuras), independente da permissão obras.manage.
  allObrasAccess: z.coerce.boolean().optional(),
  permissions: permissionsSchema,
  /// Grupos do usuário — obrigatório para o perfil Usuário: é pelo grupo que
  /// ele recebe a base de permissões e a visibilidade de documentos. O
  /// Fornecedor não tem grupo (só acessa o Hub do Fornecedor).
  groupIds: z.array(z.string().min(1)).optional(),
  active: z.coerce.boolean().optional(),
});

const updateSchema = z.object({
  name: z.string().trim().min(2).optional(),
  password: z.string().min(8, "Senha deve ter ao menos 8 caracteres").optional(),
  profile: z.nativeEnum(UserProfile).optional(),
  contractorId: z.string().nullable().optional(),
  obraIds: z.array(z.string().min(1)).optional(),
  allObrasAccess: z.coerce.boolean().optional(),
  permissions: permissionsSchema,
  groupIds: z.array(z.string().min(1)).optional(),
  active: z.coerce.boolean().optional(),
});

function sanitizePermissions(input: string[] | undefined): PermissionKey[] {
  if (!input) return [];
  return input.filter((k): k is PermissionKey =>
    ALL_PERMISSION_KEYS.includes(k as PermissionKey),
  );
}

async function publicUser(u: {
  id: string;
  name: string;
  email: string;
  profile: UserProfile;
  contractorId: string | null;
  permissions: unknown;
  active: boolean;
  allObrasAccess: boolean;
  createdAt: Date;
}) {
  const [obraAccess, memberships] = await Promise.all([
    prisma.userObraAccess.findMany({
      where: { userId: u.id },
      include: { obra: { select: { id: true, name: true, code: true } } },
    }),
    prisma.userGroupMember.findMany({
      where: { userId: u.id },
      include: { group: { select: { id: true, name: true, active: true } } },
    }),
  ]);
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    profile: u.profile,
    contractorId: u.contractorId,
    obraIds: obraAccess.map((a) => a.obraId),
    obras: obraAccess.map((a) => a.obra),
    allObrasAccess: u.allObrasAccess,
    active: u.active,
    permissions: normalizePermissions(u.permissions),
    groupIds: memberships.map((m) => m.groupId),
    groups: memberships.map((m) => m.group),
    createdAt: u.createdAt,
  };
}

/** Valida que os grupos existem e estão ativos no tenant. Na edição, um
 *  grupo inativo do qual o usuário já é membro é mantido sem erro. */
async function assertGroups(companyId: string, groupIds: string[], userId?: string) {
  const unique = [...new Set(groupIds)];
  const valid = await prisma.userGroup.count({
    where: {
      companyId,
      id: { in: unique },
      OR: [
        { active: true },
        ...(userId ? [{ members: { some: { userId } } }] : []),
      ],
    },
  });
  if (valid !== unique.length) {
    throw BadRequest("Um ou mais grupos são inválidos ou estão inativos.");
  }
  return unique;
}

async function syncUserGroups(userId: string, groupIds: string[]) {
  await prisma.$transaction(async (tx) => {
    await tx.userGroupMember.deleteMany({ where: { userId } });
    await tx.userGroupMember.createMany({
      data: groupIds.map((groupId) => ({ userId, groupId })),
    });
  });
}

async function syncUserObraAccess(
  userId: string,
  companyId: string,
  obraIds: string[] | undefined,
  allObrasAccess: boolean,
) {
  if (allObrasAccess || !obraIds) return;
  const valid = await prisma.obra.findMany({
    where: { companyId, id: { in: obraIds }, active: true },
    select: { id: true },
  });
  if (valid.length !== obraIds.length) {
    throw BadRequest("Uma ou mais obras são inválidas.");
  }
  await prisma.$transaction(async (tx) => {
    await tx.userObraAccess.deleteMany({ where: { userId } });
    await tx.userObraAccess.createMany({
      data: obraIds.map((obraId) => ({ userId, obraId })),
    });
  });
}

router.get("/permissions-catalog", (_req, res) => {
  res.json({ items: PERMISSION_CATALOG });
});

router.get(
  "/",
  requireCapability("usuarios.view", "usuarios.manage"),
  asyncHandler(async (req, res) => {
    const users = await prisma.user.findMany({
      where: { companyId: companyId(req) },
      orderBy: { createdAt: "asc" },
    });
    res.json({ items: await Promise.all(users.map(publicUser)) });
  }),
);

router.get(
  "/:id",
  requireCapability("usuarios.view", "usuarios.manage"),
  asyncHandler(async (req, res) => {
    const user = await prisma.user.findFirst({
      where: { id: String(req.params.id), companyId: companyId(req) },
    });
    if (!user) throw NotFound("Usuário não encontrado");
    res.json(await publicUser(user));
  }),
);

router.post(
  "/",
  requireCapability("usuarios.manage"),
  asyncHandler(async (req, res) => {
    const data = createSchema.parse(req.body);
    const email = data.email.toLowerCase();

    // Mensagem genérica: e-mail é único na plataforma inteira (cross-tenant);
    // confirmar "já existe" permitiria enumerar contas de outros tenants
    // (auditoria F16 — CWE-203).
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      throw BadRequest(
        "Não foi possível concluir o cadastro com este e-mail. Verifique os dados ou use outro endereço.",
      );
    }

    if (data.contractorId) {
      const contractor = await prisma.contractor.findFirst({
        where: { id: data.contractorId, companyId: companyId(req) },
        select: { id: true },
      });
      if (!contractor) throw BadRequest("Fornecedor não encontrado.");
    }

    const isSupplier = data.profile === "SUPPLIER";
    if (isSupplier && !data.contractorId) {
      throw BadRequest("Fornecedor deve estar vinculado a uma empresa.");
    }
    if (!isSupplier && !data.groupIds?.length) {
      throw BadRequest("Selecione ao menos um grupo para o usuário.");
    }

    // Fornecedor não tem grupo, permissão nem obra própria: o escopo dele é
    // derivado da empreiteira vinculada (lib/scope.ts).
    const groupIds = isSupplier ? [] : await assertGroups(companyId(req), data.groupIds!);

    // Sem senha informada: fluxo padrão de convite por e-mail (o usuário
    // define a própria senha). Com senha: admin define o acesso na hora.
    const sendInvite = !data.password;
    const inviteToken = sendInvite ? randomBytes(32).toString("hex") : null;
    const inviteTokenExpiresAt = sendInvite
      ? new Date(Date.now() + INVITE_TOKEN_TTL_MS)
      : null;
    const passwordHash = await hashPassword(
      data.password ?? randomBytes(32).toString("hex"),
    );

    const permissions = isSupplier ? [] : sanitizePermissions(data.permissions);
    const allObrasAccess = isSupplier ? false : (data.allObrasAccess ?? false);

    const created = await prisma.user.create({
      data: {
        companyId: companyId(req),
        name: data.name,
        email,
        passwordHash,
        profile: data.profile,
        contractorId: isSupplier ? data.contractorId! : null,
        active: sendInvite ? false : (data.active ?? true),
        allObrasAccess,
        permissions: permissions as unknown as Prisma.InputJsonValue,
        inviteToken,
        inviteTokenExpiresAt,
      },
    });

    const obraIds = isSupplier
      ? []
      : data.obraIds ??
      (
        await prisma.obra.findMany({
          where: { companyId: companyId(req), active: true },
          select: { id: true },
          take: 1,
        })
      ).map((o) => o.id);

    await syncUserObraAccess(
      created.id,
      companyId(req),
      obraIds,
      allObrasAccess,
    );
    await syncUserGroups(created.id, groupIds);

    let inviteSent: boolean | undefined;
    let inviteUrl: string | undefined;
    if (sendInvite && inviteToken) {
      const company = await prisma.company.findUnique({
        where: { id: companyId(req) },
        select: { name: true },
      });
      inviteSent = await sendUserInviteEmail({
        recipientEmail: email,
        recipientName: data.name,
        companyName: company?.name ?? "",
        inviteToken,
      });
      // Sempre devolvemos o link — o e-mail é só uma conveniência; se falhar
      // (Resend não configurado, domínio não verificado etc.), o admin ainda
      // consegue copiar e enviar manualmente.
      inviteUrl = `${env.FRONTEND_URL.replace(/\/$/, "")}/aceitar-convite?token=${encodeURIComponent(inviteToken)}`;
    }

    await recordAudit({
      ...auditContext(req),
      action: "USER_CREATED",
      entityType: "user",
      entityId: created.id,
      meta: { email, profile: data.profile, permissions, groupIds, invited: sendInvite },
    });

    res.status(201).json({
      ...(await publicUser(created)),
      ...(sendInvite ? { inviteSent, inviteUrl } : {}),
    });
  }),
);

router.patch(
  "/:id",
  requireCapability("usuarios.manage"),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const data = updateSchema.parse(req.body);

    const existing = await prisma.user.findFirst({
      where: { id, companyId: companyId(req) },
    });
    if (!existing) throw NotFound("Usuário não encontrado");

    if (data.contractorId) {
      const contractor = await prisma.contractor.findFirst({
        where: { id: data.contractorId, companyId: companyId(req) },
        select: { id: true },
      });
      if (!contractor) throw BadRequest("Fornecedor não encontrado.");
    }

    const nextProfile = data.profile ?? existing.profile;
    const isSupplier = nextProfile === "SUPPLIER";
    const nextContractorId = isSupplier
      ? "contractorId" in data
        ? data.contractorId ?? null
        : existing.contractorId
      : null;
    if (isSupplier && !nextContractorId) {
      throw BadRequest("Fornecedor deve estar vinculado a uma empresa.");
    }
    if (!isSupplier && data.groupIds !== undefined && data.groupIds.length === 0) {
      throw BadRequest("Selecione ao menos um grupo para o usuário.");
    }
    // Voltar de Fornecedor para Usuário exige grupo: ele estava sem nenhum.
    if (
      !isSupplier &&
      existing.profile === "SUPPLIER" &&
      !data.groupIds?.length
    ) {
      throw BadRequest("Selecione ao menos um grupo para o usuário.");
    }

    // Ao virar Fornecedor, o usuário perde grupos, permissões e obras
    // liberadas — o único acesso passa a ser o Hub do Fornecedor.
    const nextGroupIds = isSupplier
      ? []
      : data.groupIds
        ? await assertGroups(companyId(req), data.groupIds, id)
        : undefined;
    const nextPermissions = isSupplier
      ? []
      : data.permissions !== undefined
        ? sanitizePermissions(data.permissions)
        : normalizePermissions(existing.permissions);
    const nextAllObrasAccess = isSupplier
      ? false
      : data.allObrasAccess !== undefined
        ? data.allObrasAccess
        : existing.allObrasAccess;
    const nextObraIds = isSupplier ? [] : data.obraIds;
    const permissionsWritten = isSupplier || data.permissions !== undefined;

    const updated = await prisma.user.update({
      where: { id },
      data: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.profile !== undefined ? { profile: data.profile } : {}),
        ...(data.active !== undefined ? { active: data.active } : {}),
        contractorId: nextContractorId,
        allObrasAccess: nextAllObrasAccess,
        ...(permissionsWritten
          ? {
              permissions: nextPermissions as unknown as Prisma.InputJsonValue,
            }
          : {}),
        ...(data.password
          ? { passwordHash: await hashPassword(data.password) }
          : {}),
      },
    });

    if (nextObraIds) {
      await syncUserObraAccess(
        updated.id,
        companyId(req),
        nextObraIds,
        nextAllObrasAccess,
      );
    }
    if (nextGroupIds) {
      await syncUserGroups(updated.id, nextGroupIds);
    }

    const permissionsChanged =
      permissionsWritten &&
      JSON.stringify(normalizePermissions(existing.permissions).sort()) !==
        JSON.stringify([...nextPermissions].sort());

    await recordAudit({
      ...auditContext(req),
      action: permissionsChanged ? "USER_PERMISSIONS_CHANGED" : "USER_UPDATED",
      entityType: "user",
      entityId: updated.id,
      meta: {
        changedFields: Object.keys(data),
        ...(permissionsChanged
          ? {
              permissionsBefore: normalizePermissions(existing.permissions),
              permissionsAfter: nextPermissions,
            }
          : {}),
      },
    });

    res.json(await publicUser(updated));
  }),
);

export const usersRoutes = router;
