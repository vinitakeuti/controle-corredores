import { oauthJson, oauthOrigin, oauthPreflight, protectedResourceMetadata } from "@/lib/mcp/oauth";

export const dynamic = "force-dynamic";

/** Metadados do recurso protegido (RFC 9728), na raiz e no caminho do servidor MCP (/.well-known/oauth-protected-resource/api/mcp). */
export function GET(request: Request) {
  return oauthJson({ status: 200, body: protectedResourceMetadata(oauthOrigin(request.headers)) });
}

export const OPTIONS = oauthPreflight;
