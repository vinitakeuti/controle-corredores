import { NextResponse } from "next/server";
import { getCurrentUser, isStaffRole } from "@/lib/auth";
import { revokeGrant } from "@/lib/mcp/oauth";
import { isSameOrigin, noStoreHeaders } from "@/lib/security";

/** Desconecta um Claude: a pessoa desconecta os próprios; administradores, os de qualquer pessoa da equipe. */
export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  if (!isSameOrigin(request)) return NextResponse.json({ error: "Origem inválida" }, { status: 403, headers: noStoreHeaders() });
  const user = await getCurrentUser();
  if (!user || !isStaffRole(user.role)) return NextResponse.json({ error: "Sem permissão" }, { status: 403, headers: noStoreHeaders() });
  const { id } = await context.params;
  const revoked = id.length <= 40 && await revokeGrant(id, user);
  if (!revoked) return NextResponse.json({ error: "Conexão não encontrada. Atualize a página." }, { status: 404, headers: noStoreHeaders() });
  return NextResponse.json({ ok: true }, { headers: noStoreHeaders() });
}
