import { partnerAdminLogin } from "@/lib/partner-admin-login";

// Painel das planilhas de HYROX (pacelabcoaching.com/hyrox/admin): mesma conta de admin ou gerente da gestão.
export async function POST(request: Request) {
  return partnerAdminLogin(request, { secret: process.env.HYROX_AUTH_SHARED_SECRET, header: "x-hyrox-auth-secret", unavailable: "Integração do HYROX indisponível." });
}
