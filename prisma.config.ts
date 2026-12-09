import { defineConfig } from "prisma/config";

// O Prisma 7 não lê o .env sozinho. No computador, o arquivo é carregado aqui; no container, as
// variáveis já chegam pelo EasyPanel e não existe .env.
try {
  process.loadEnvFile();
} catch {
  // Sem .env: segue com as variáveis do ambiente.
}

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations", seed: "tsx prisma/seed.ts" },
  // Só "migrate" e "db" usam a URL; o "prisma generate" do build roda sem ela.
  datasource: { url: process.env.DATABASE_URL ?? "" },
});
