import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

// O Prisma 6 lia o ?schema= da DATABASE_URL; o adaptador do pg só recebe o schema como opção.
// O search_path leva o mesmo schema para as consultas em SQL puro.
function schemaFrom(url: string | undefined) {
  if (!url) return undefined;
  try {
    const schema = new URL(url).searchParams.get("schema");
    return schema && /^[A-Za-z_][A-Za-z0-9_]*$/.test(schema) ? schema : undefined;
  } catch {
    return undefined;
  }
}

function createPrismaClient() {
  const connectionString = process.env.DATABASE_URL;
  const schema = schemaFrom(connectionString);
  // O Prisma 7 conecta pelo driver pg. Sem limite, o pg espera a conexão para sempre; 5 s é o que o
  // Prisma 6 usava.
  const adapter = new PrismaPg(
    { connectionString, connectionTimeoutMillis: 5_000, ...(schema ? { options: `-c search_path=${schema}` } : {}) },
    schema ? { schema } : undefined,
  );
  return new PrismaClient({ adapter });
}

export const prisma = globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
