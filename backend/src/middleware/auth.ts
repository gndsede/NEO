import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import type { UserProfile } from "@prisma/client";
import { env } from "../config/env.js";
import { prisma } from "../lib/prisma.js";
import { Forbidden, Unauthorized } from "../lib/errors.js";
import {
  hasAnyCapability,
  hasCapability,
  type PermissionKey,
  type PermissionList,
} from "../lib/permissions.js";
import {
  loadAllowedDocumentTypesForUser,
  loadEffectivePermissions,
  loadObraIdsForUser,
  resolveActiveObraId,
  type AuthScope,
} from "../lib/scope.js";

/** Nome de domínio para o escopo que fica em `req.user`. Alias de tipo, e não
 *  `interface ... extends {}`, que o eslint reporta como equivalente ao
 *  supertipo — aqui nada faz merge em `AuthUser`, então o alias é idêntico. */
export type AuthUser = AuthScope;

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

/** Audience dos tokens de sessão. Distingue de tokens de pré-2FA ("pre-auth")
 *  e de super-admin ("super-admin"), que NÃO valem como sessão de usuário. */
export const ACCESS_TOKEN_AUDIENCE = "access";

export interface AccessTokenClaims {
  sub: string;
  companyId: string;
  profile: UserProfile;
  email: string;
  contractorId: string | null;
  permissions?: PermissionList;
  aud?: string;
}

export function signUserToken(
  user: AuthUser,
  options?: { expiresIn?: string },
): string {
  const claims: AccessTokenClaims = {
    sub: user.id,
    companyId: user.companyId,
    profile: user.profile,
    email: user.email,
    contractorId: user.contractorId,
    permissions: user.permissions,
    aud: ACCESS_TOKEN_AUDIENCE,
  };
  return jwt.sign(claims, env.JWT_SECRET, {
    expiresIn: (options?.expiresIn ??
      env.JWT_EXPIRES_IN) as jwt.SignOptions["expiresIn"],
  });
}

/**
 * Rotas que o perfil Fornecedor pode chamar: a própria sessão/conta (/auth) e
 * o Hub do Fornecedor. Todo o resto é negado aqui, antes de qualquer
 * requireCapability — inclusive rotas que só exigem autenticação.
 */
const SUPPLIER_ALLOWED_BASES = ["/auth", "/supplier-hub"];

function isSupplierAllowedRoute(req: Request): boolean {
  return SUPPLIER_ALLOWED_BASES.some((base) => req.baseUrl.endsWith(base));
}

async function buildAuthUser(
  decoded: AccessTokenClaims,
  req: Request,
): Promise<AuthUser> {
  // Checagem por requisição: usuário ainda ativo e empresa em situação regular.
  // Garante que desativação de conta / bloqueio de tenant derrube sessões vivas.
  const account = await prisma.user.findFirst({
    where: { id: decoded.sub, companyId: decoded.companyId },
    select: {
      active: true,
      allObrasAccess: true,
      permissions: true,
      profile: true,
      contractorId: true,
      company: { select: { blocked: true, licenseExpiresAt: true } },
    },
  });
  if (!account?.active) {
    throw Unauthorized("Conta desativada ou inexistente.");
  }
  if (account.company.blocked) {
    throw Forbidden("Empresa bloqueada. Entre em contato com o suporte NEO.");
  }
  if (
    account.company.licenseExpiresAt &&
    account.company.licenseExpiresAt < new Date()
  ) {
    throw Forbidden("Licença expirada. Entre em contato com o suporte NEO.");
  }

  // Lidas do banco (não do JWT): individuais + grupos ativos. Assim revogar
  // uma permissão ou mudar o grupo vale já na próxima requisição.
  // Perfil e empreiteira também vêm do banco: trocar um usuário para
  // Fornecedor (ou de volta) vale já na próxima requisição, sem novo login.
  const permissions = await loadEffectivePermissions({
    userId: decoded.sub,
    companyId: decoded.companyId,
    ownPermissions: account.permissions,
    profile: account.profile,
  });
  const obraIds = await loadObraIdsForUser({
    userId: decoded.sub,
    companyId: decoded.companyId,
    permissions,
    allObrasAccess: account.allObrasAccess,
    profile: account.profile,
    contractorId: account.contractorId,
  });

  if (account.profile === "SUPPLIER") {
    if (!isSupplierAllowedRoute(req)) {
      throw Forbidden("Usuário fornecedor só tem acesso ao Hub do Fornecedor.");
    }
    if (!account.contractorId || obraIds.length === 0) {
      throw Forbidden("Fornecedor sem empresa vinculada ou com obra inativa.");
    }
  }

  // Gestores de obra podem acessar o sistema mesmo sem obras ativas (ex.: cadastrar a primeira).
  if (
    obraIds.length === 0 &&
    !hasCapability({ permissions }, "obras.manage") &&
    !account.allObrasAccess
  ) {
    throw Forbidden("Nenhuma obra liberada para este usuário.");
  }

  const activeObraId = resolveActiveObraId(req, obraIds);
  const allowedDocumentTypes = await loadAllowedDocumentTypesForUser({
    userId: decoded.sub,
    companyId: decoded.companyId,
  });

  return {
    id: decoded.sub,
    companyId: decoded.companyId,
    profile: account.profile,
    email: decoded.email,
    permissions,
    contractorId: account.contractorId ?? null,
    obraIds,
    activeObraId,
    allObrasAccess: account.allObrasAccess,
    allowedDocumentTypes,
  };
}

export function authenticate(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  void (async () => {
    try {
      const header = req.headers.authorization;
      if (!header?.startsWith("Bearer ")) {
        throw Unauthorized("Token de acesso ausente");
      }
      const token = header.slice("Bearer ".length).trim();
      const decoded = jwt.verify(token, env.JWT_SECRET, {
        algorithms: ["HS256"],
      }) as AccessTokenClaims;
      // Rejeita tokens de outros fluxos (pré-2FA, super-admin) usados como sessão.
      if (decoded.aud !== ACCESS_TOKEN_AUDIENCE) {
        throw Unauthorized("Token inválido para esta operação");
      }
      req.user = await buildAuthUser(decoded, req);
      next();
    } catch (e) {
      if (e instanceof jwt.JsonWebTokenError || e instanceof jwt.TokenExpiredError) {
        next(Unauthorized("Token inválido ou expirado"));
        return;
      }
      next(e);
    }
  })();
}

/** Exige ao menos uma das permissões listadas. */
export function requireCapability(...keys: PermissionKey[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) throw Unauthorized();
    if (!hasAnyCapability(req.user, keys)) {
      throw Forbidden("Você não tem permissão para esta ação");
    }
    next();
  };
}

/** Exige uma permissão específica. */
export function requirePermission(key: PermissionKey) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) throw Unauthorized();
    if (!hasCapability(req.user, key)) {
      throw Forbidden("Você não tem permissão para esta ação");
    }
    next();
  };
}
