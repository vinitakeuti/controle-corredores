import { partnerAdminLogin } from "@/lib/partner-admin-login";

// Painel de inscritos do Lab Verão (pacelabcoaching.com/lab-verao/admin): mesma conta de admin ou gerente da gestão.
export async function POST(request: Request) {
  return partnerAdminLogin(request, { secret: process.env.LAB_VERAO_AUTH_SHARED_SECRET, header: "x-lab-verao-auth-secret", unavailable: "Integração do Lab Verão indisponível." });
}
