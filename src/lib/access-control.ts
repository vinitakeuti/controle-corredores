export const managerFeatures = ["overview", "demands", "sales", "students", "analysis", "finance", "plans", "marketing", "integrations", "assistant"] as const;
export type ManagerFeature = typeof managerFeatures[number];

export function canAccessFeature(user: { role: string; managerPermissions: unknown }, feature: ManagerFeature) {
  if (user.role === "ADMIN") return true;
  if (user.role === "OPERATOR") return ["demands", "sales", "students", "analysis", "assistant"].includes(feature);
  if (user.role !== "MANAGER") return false;
  return Boolean(user.managerPermissions && typeof user.managerPermissions === "object" && !Array.isArray(user.managerPermissions) && (user.managerPermissions as Record<string, unknown>)[feature] === true);
}

// Administradores sempre podem; os demais precisam da permissão definida em
// Configurações e de acesso à área de alunos, onde o link é gerado.
export function canGeneratePasswordResetLink(user: { role: string; managerPermissions: unknown; passwordResetLinkAccess: boolean }) {
  if (!canAccessFeature(user, "students")) return false;
  return user.role === "ADMIN" || user.passwordResetLinkAccess;
}

// Congelar o plano de um aluno: administradores e gerentes com a área Alunos sempre podem;
// operadores só com a permissão marcada em Configurações > Equipe.
export function canFreezePlan(user: { role: string; managerPermissions: unknown; planFreezeAccess: boolean }) {
  if (!canAccessFeature(user, "students")) return false;
  return user.role === "ADMIN" || user.role === "MANAGER" || user.planFreezeAccess;
}
