import { partnerAdminLogin } from "@/lib/partner-admin-login";

export async function POST(request: Request) {
  return partnerAdminLogin(request, { secret: process.env.STORE_AUTH_SHARED_SECRET, header: "x-store-auth-secret", unavailable: "Integração da loja indisponível." });
}
