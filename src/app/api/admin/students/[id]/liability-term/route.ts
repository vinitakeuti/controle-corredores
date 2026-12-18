import { NextResponse } from "next/server";
import { UserRole } from "@/generated/prisma/enums";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { isSameOrigin, noStoreHeaders } from "@/lib/security";
import { reviewLiabilityTerm, StudentActionError } from "@/lib/student-admin-actions";

async function staffUser(request: Request) {
  if (!isSameOrigin(request)) return null;
  const user = await getCurrentUser();
  return user?.role === UserRole.ADMIN || user?.role === UserRole.OPERATOR ? user : null;
}

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const staff = await staffUser(request);
  if (!staff) return NextResponse.json({ error: "Apenas colaboradores podem consultar o termo." }, { status: 403, headers: noStoreHeaders() });
  const { id } = await context.params;
  const student = await prisma.user.findFirst({ where: { id, role: UserRole.STUDENT }, select: { name: true, liabilityTermSignedPdf: true, liabilityTermFileName: true } });
  if (!student?.liabilityTermSignedPdf) return NextResponse.json({ error: "Nenhum PDF assinado foi enviado." }, { status: 404, headers: noStoreHeaders() });
  const fallbackName = `termo-assinado-${student.name.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase() || "aluno"}.pdf`;
  return new NextResponse(student.liabilityTermSignedPdf, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${student.liabilityTermFileName ?? fallbackName}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const staff = await staffUser(request);
    if (!staff) return NextResponse.json({ error: "Apenas colaboradores podem validar o termo." }, { status: 403, headers: noStoreHeaders() });
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return NextResponse.json({ error: "Formato inválido" }, { status: 415, headers: noStoreHeaders() });
    const { id } = await context.params;
    const body = await request.json() as Record<string, unknown>;
    const action = body.action === "APPROVE" || body.action === "REJECT" ? body.action : null;
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 1000) : "";
    if (!action) return NextResponse.json({ error: "Escolha aprovar ou solicitar novo envio." }, { status: 400, headers: noStoreHeaders() });

    const result = await reviewLiabilityTerm({ studentId: id, action, note, reviewerId: staff.id });
    return NextResponse.json({ ok: true, status: result.status }, { headers: noStoreHeaders() });
  } catch (error) {
    if (error instanceof StudentActionError) return NextResponse.json({ error: error.message }, { status: error.status, headers: noStoreHeaders() });
    console.error("liability term review failed", error);
    return NextResponse.json({ error: "Não foi possível atualizar a validação do termo." }, { status: 502, headers: noStoreHeaders() });
  }
}
