import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { InfluencerType, UserRole } from "@/generated/prisma/enums";
import { canAccessFeature, type ManagerFeature } from "@/lib/access-control";
import { prisma } from "@/lib/prisma";
import { hashOpaqueToken } from "@/lib/tokens";

export const SESSION_COOKIE = "pabula_session";
const SECURE_SESSION_COOKIE = "__Host-pabula_session";
const SESSION_DAYS = 30;
const DUMMY_PASSWORD_HASH = "$2b$12$lv3TuqeJTudJVUBnpLI.Q.hwS2EH.ZwxC6GkJzwFO5QhLhqluIMrW";

export type SessionUser = {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  active: boolean;
  tutorialSeenAt: Date | null;
  managerPermissions: unknown;
  passwordResetLinkAccess: boolean;
  planFreezeAccess: boolean;
  // Expert ou Creator (aluno ou parceiro): libera o portal do programa. Pausado
  // continua vendo histórico e repasses; só o cupom deixa de valer.
  influencer: { id: string; type: InfluencerType; active: boolean } | null;
};

export { canAccessFeature, type ManagerFeature } from "@/lib/access-control";

export function isStaffRole(role: UserRole) {
  return role === UserRole.ADMIN || role === UserRole.MANAGER || role === UserRole.OPERATOR;
}

export function defaultPathForRole(role: UserRole) {
  if (role === UserRole.ADMIN) return "/admin";
  if (role === UserRole.MANAGER) return "/admin";
  if (role === UserRole.OPERATOR) return "/admin/alunos";
  if (role === UserRole.PARTNER) return "/programa";
  return "/aluno";
}

function isSecureRequest(request?: Request) {
  if (!request) return process.env.NODE_ENV === "production";
  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  return forwardedProto === "https" || new URL(request.url).protocol === "https:";
}

function getSessionCookieValue(cookieStore: Awaited<ReturnType<typeof cookies>>) {
  return cookieStore.get(SECURE_SESSION_COOKIE)?.value ?? cookieStore.get(SESSION_COOKIE)?.value;
}

export async function verifyCredentialsIncludingInactive(email: string, password: string) {
  const normalizedEmail = email.toLowerCase().trim();
  const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });
  const isValid = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);
  if (!isValid) return null;
  if (!user) return null;

  return user;
}

export async function verifyCredentials(email: string, password: string) {
  const user = await verifyCredentialsIncludingInactive(email, password);
  return user?.active ? user : null;
}

export async function createSession(userId: string, request?: Request) {
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  await prisma.session.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  await prisma.session.create({ data: { tokenHash: hashOpaqueToken(token), userId, expiresAt } });

  const cookieStore = await cookies();
  const secure = isSecureRequest(request);
  cookieStore.set(secure ? SECURE_SESSION_COOKIE : SESSION_COOKIE, token, {
    httpOnly: true,
    secure,
    sameSite: "lax",
    expires: expiresAt,
    path: "/",
  });
}

export async function destroySession() {
  const cookieStore = await cookies();
  const token = getSessionCookieValue(cookieStore);
  if (token) await prisma.session.deleteMany({ where: { tokenHash: hashOpaqueToken(token) } });
  cookieStore.delete(SECURE_SESSION_COOKIE);
  cookieStore.delete(SESSION_COOKIE);
}

type SessionAccess = { allowInactiveStudent?: boolean };

export async function getCurrentUser(options: SessionAccess = {}): Promise<SessionUser | null> {
  const cookieStore = await cookies();
  const token = getSessionCookieValue(cookieStore);
  if (!token) return null;

  const session = await prisma.session.findUnique({
    where: { tokenHash: hashOpaqueToken(token) },
    include: { user: { include: { influencer: { select: { id: true, type: true, active: true } } } } },
  });

  if (!session || session.expiresAt < new Date() || (!session.user.active && session.user.role !== UserRole.STUDENT)) {
    if (session) await prisma.session.delete({ where: { id: session.id } });
    return null;
  }

  // Only the account-status screen can opt into this limited session.
  // Payment, plan and management APIs continue requiring an active account.
  if (!session.user.active && !options.allowInactiveStudent) return null;

  return {
    id: session.user.id,
    name: session.user.name,
    email: session.user.email,
    role: session.user.role,
    active: session.user.active,
    tutorialSeenAt: session.user.tutorialSeenAt,
    managerPermissions: session.user.managerPermissions,
    passwordResetLinkAccess: session.user.passwordResetLinkAccess,
    planFreezeAccess: session.user.planFreezeAccess,
    influencer: session.user.influencer ? { id: session.user.influencer.id, type: session.user.influencer.type, active: session.user.influencer.active } : null,
  };
}

export async function requireUser(options: SessionAccess = {}) {
  const user = await getCurrentUser(options);
  if (!user) redirect("/login");
  return user;
}

export async function requireRole(role: UserRole, options: SessionAccess = {}) {
  const user = await requireUser(options);
  if (user.role !== role) redirect(defaultPathForRole(user.role));
  return user;
}

export async function requireStaff() {
  const user = await requireUser();
  if (!isStaffRole(user.role)) redirect(defaultPathForRole(user.role));
  return user;
}

export async function requireFeature(feature: ManagerFeature) {
  const user = await requireStaff();
  if (!canAccessFeature(user, feature)) redirect("/admin/sem-acesso");
  return user;
}
