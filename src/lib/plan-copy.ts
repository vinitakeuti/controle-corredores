// Textos de apresentação dos planos para quem está escolhendo (aluno e cadastro próprio).

export function serviceDescription(name: string) {
  const normalized = name.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  if (normalized.includes("corrida") && (normalized.includes("fortalecimento") || normalized.includes("forca"))) return "O plano completo para uma rotina mais consistente.";
  if (normalized.includes("corrida")) return "Planos de treino para sua evolução na corrida.";
  if (normalized.includes("fortalecimento") || normalized.includes("forca")) return "Treinos de força e mobilidade para sua performance.";
  return "Escolha a duração que melhor se encaixa na sua rotina.";
}

// Modalidades simples primeiro (em ordem alfabética), combinações ("Corrida + Fortalecimento") por último.
export function compareServices(a: string, b: string) {
  const combo = (name: string) => (name.includes("+") ? 1 : 0);
  return combo(a) - combo(b) || a.localeCompare(b, "pt-BR");
}
