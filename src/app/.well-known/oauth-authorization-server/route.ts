import { authorizationServerMetadata, oauthJson, oauthOrigin, oauthPreflight } from "@/lib/mcp/oauth";

export const dynamic = "force-dynamic";

/** Metadados do servidor de autorização (RFC 8414): onde autorizar, trocar tokens e registrar o aplicativo. */
export function GET(request: Request) {
  return oauthJson({ status: 200, body: authorizationServerMetadata(oauthOrigin(request.headers)) });
}

export const OPTIONS = oauthPreflight;
