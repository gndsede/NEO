import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "./setup.js";
import { prisma } from "../src/lib/prisma.js";
import { signUserToken } from "../src/middleware/auth.js";

/**
 * Perfil Fornecedor: o único acesso é o Hub do Fornecedor, restrito à própria
 * empresa. Mesmo com permissões gravadas no usuário (resíduo de quando ele era
 * "Usuário"), nenhuma rota interna responde.
 */

const MARK = `supplier-hub-test-${Date.now()}`;

let companyId: string;
let supplierToken: string;
let contractorId: string;
let otherWorkerName: string;

beforeAll(async () => {
  const company = await prisma.company.create({ data: { name: `${MARK}-company` } });
  companyId = company.id;
  const obra = await prisma.obra.create({ data: { companyId, name: `${MARK}-obra` } });

  const contractor = await prisma.contractor.create({
    data: { companyId, obraId: obra.id, name: `${MARK}-contractor` },
  });
  contractorId = contractor.id;
  const other = await prisma.contractor.create({
    data: { companyId, obraId: obra.id, name: `${MARK}-other` },
  });

  await prisma.contractorRequirementItem.create({
    data: {
      companyId,
      contractorId,
      source: "MANUAL",
      name: "Contrato social",
      documentType: "STANDARD",
      frequency: "ONE_TIME",
    },
  });

  async function addWorker(name: string, cId: string) {
    const worker = await prisma.worker.create({
      data: {
        companyId,
        fullName: name,
        cpf: `${name}-cpf`,
        cpfHash: `${name}-cpf-hash`,
        qrHash: `${name}-qr`,
      },
    });
    const assignment = await prisma.workerAssignment.create({
      data: { companyId, workerId: worker.id, obraId: obra.id, contractorId: cId, role: "Pedreiro" },
    });
    await prisma.workerRequirementItem.create({
      data: {
        companyId,
        workerId: worker.id,
        assignmentId: assignment.id,
        source: "MANUAL",
        name: "ASO",
        documentType: "SAFETY",
        frequency: "BY_EXPIRY",
        phase: "ENTRADA",
      },
    });
  }
  await addWorker(`${MARK}-mine`, contractorId);
  otherWorkerName = `${MARK}-not-mine`;
  await addWorker(otherWorkerName, other.id);

  const user = await prisma.user.create({
    data: {
      companyId,
      name: `${MARK}-user`,
      email: `${MARK}@example.com`,
      passwordHash: "unused-in-this-test",
      active: true,
      profile: "SUPPLIER",
      contractorId,
      // Resíduo proposital: o perfil Fornecedor precisa ignorá-lo.
      permissions: ["documentos.view", "colaboradores.view", "fornecedores.view"],
      totpEnabled: true,
    },
  });

  supplierToken = signUserToken({
    id: user.id,
    companyId,
    profile: "SUPPLIER",
    email: user.email,
    permissions: [],
    contractorId,
    obraIds: [],
    activeObraId: null,
    allObrasAccess: false,
    allowedDocumentTypes: null,
  });
});

afterAll(async () => {
  await prisma.company.deleteMany({ where: { id: companyId } });
});

describe("Hub do Fornecedor", () => {
  it("devolve só a empresa do fornecedor e os colaboradores dela", async () => {
    const res = await request(app)
      .get("/api/supplier-hub")
      .set("Authorization", `Bearer ${supplierToken}`);
    expect(res.status).toBe(200);
    expect(res.body.contractor.id).toBe(contractorId);
    expect(res.body.companyDocuments).toHaveLength(1);
    expect(res.body.companyDocuments[0].status).toBe("EM_FALTA");
    expect(res.body.workers).toHaveLength(1);
    expect(res.body.workers[0].name).toBe(`${MARK}-mine`);
    expect(JSON.stringify(res.body)).not.toContain(otherWorkerName);
  });

  it.each(["/api/contractors", "/api/workers", "/api/documents/pending", "/api/obras"])(
    "nega %s ao fornecedor (403)",
    async (path) => {
      const res = await request(app).get(path).set("Authorization", `Bearer ${supplierToken}`);
      expect(res.status).toBe(403);
    },
  );

  it("mantém /auth/me liberado e sem permissões", async () => {
    const res = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${supplierToken}`);
    expect(res.status).toBe(200);
    expect(res.body.user.profile).toBe("SUPPLIER");
    expect(res.body.user.permissions).toEqual([]);
  });
});
