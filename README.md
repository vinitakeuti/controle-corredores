<p align="center"><img src=".github/assets/banner.png" alt="Pace Lab — Sistema de gestão" width="100%"></p>

# Pace Lab — Controle de assinaturas

Base inicial em Next.js, Prisma e PostgreSQL para uma equipe de corredores e atletas.

## Rodando localmente

1. Copie `.env.example` para `.env` e ajuste `DATABASE_URL`.
2. Suba o PostgreSQL: `docker compose up -d db`.
3. Instale as dependências: `npm install`.
4. Crie as tabelas: `npm run db:deploy`.
5. Popule o ambiente de demonstração: `npm run db:seed`.
6. Rode: `npm run dev`.

Usuários de demonstração:

- Admin: `admin@pabula.com` / `Admin@123`
- Aluno: `aluno@pabula.com` / `Aluno@123`

## Deploy no EasyPanel

O `Dockerfile` usa o modo standalone do Next.js, escuta explicitamente em `0.0.0.0:3000` e executa `prisma migrate deploy` antes de iniciar o servidor, aplicando automaticamente as migrations presentes em `prisma/migrations` quando o container sobe conectado ao Postgres. O container também possui healthcheck em `/login`.

Configure no serviço as variáveis `DATABASE_URL`, `SESSION_SECRET` e `INTEGRATION_ENCRYPTION_KEY`. Use chaves aleatórias estáveis com pelo menos 32 caracteres para `SESSION_SECRET` e `INTEGRATION_ENCRYPTION_KEY`. `APPMAX_WEBHOOK_TOKEN` é necessário quando o webhook da Appmax for habilitado, mas não é necessário para o processo HTTP subir. Não é necessário publicar a porta do Postgres; o serviço web precisa apenas alcançar o banco pela rede configurada no EasyPanel.

No EasyPanel, em `Domains & Proxy`, use `Proxy Port = 3000`. O `DATABASE_URL` deve apontar para o nome do serviço PostgreSQL dentro da rede do projeto, nunca para `localhost`. A porta publicada do banco não é necessária para o app.

Se o serviço aparecer como `not reachable`, confira primeiro se o domínio está encaminhando para a porta interna `3000`. Depois leia os logs de runtime: o container agora interrompe o startup com uma mensagem explícita quando `SESSION_SECRET`, `INTEGRATION_ENCRYPTION_KEY` ou `DATABASE_URL` estiverem ausentes.

Em produção, publique o serviço atrás de HTTPS. Quando a requisição chegar com HTTPS, a sessão usa automaticamente um cookie `__Host-`; em desenvolvimento/local HTTP, usa um cookie compatível com `localhost`.

## E-mail SMTP

O envio usa o servidor SMTP da hospedagem. No EasyPanel, configure:

```text
SMTP_HOST=mail.vixpi.host
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=contato@pacelabcoaching.com
SMTP_PASSWORD=senha-da-caixa-de-email
EMAIL_FROM=Pace Lab <contato@pacelabcoaching.com>
APP_URL=https://gestao.pacelabcoaching.com
EMAIL_CRON_SECRET=chave-aleatoria-longa
```

Depois de reiniciar o serviço, abra `Administração > Configurações > E-mails` para enviar testes dos modelos: redefinição de senha, pagamento falho, pagamento confirmado, lembrete de vencimento e mensalidade em atraso.

Os lembretes de cobrança rodam sozinhos, sem configurar nada no EasyPanel: o processo que inicia o servidor (`scripts/start-container.mjs` ou `npm start`) chama a verificação a cada hora, das 09h às 20h de Maceió. Ela envia:

- **Vencimento amanhã:** para assinaturas ativas que vencem no dia seguinte.
- **Mensalidade em atraso:** a partir do dia seguinte ao vencimento (3 dias para Pix Automático e cartão recorrente, que podem demorar a confirmar), para vencimentos de até 10 dias atrás. Cortesias, contas inativas e assinaturas canceladas ficam de fora.

Cada aviso vale uma vez por aluno e vencimento. Se o envio falhar, a verificação tenta de novo na hora seguinte, até 3 vezes. A tela de e-mails mostra a última verificação e avisa se a automática parou de rodar. Para desligar, use `EMAIL_REMINDERS_AUTOMATIC=false`. Isso também desliga o início e o fim automáticos dos congelamentos (veja abaixo); nesse caso, eles só avançam pelo botão "Verificar agora" ou pelo cron externo.

Um cron externo continua opcional: uma requisição GET para `https://gestao.pacelabcoaching.com/api/cron/email-reminders` com o header `Authorization: Bearer SEU_EMAIL_CRON_SECRET`. Sem `EMAIL_CRON_SECRET`, o servidor gera um segredo próprio a cada início, usado só pelo agendador interno.

## Congelamento do plano

Quando o aluno não pode treinar (lesão ou outra intercorrência), o plano pode ser congelado no perfil do aluno, na seção "Congelamento do plano". Administradores e gerentes com a área Alunos podem congelar sempre; operadores só quando a opção "Congelar planos de alunos" estiver marcada em `Configurações > Equipe`.

- **Início:** hoje, até 60 dias atrás ou até 90 dias à frente. Uma data futura fica agendada e começa sozinha no dia.
- **Dias restantes:** a tela mostra quantos dias do período pago sobram a partir do início. Esses dias ficam guardados.
- **Volta:** a previsão de volta é opcional. Com data, o plano descongela sozinho nesse dia. Sem data, alguém clica em "Descongelar" e informa o dia da volta. O novo vencimento é o dia da volta mais os dias guardados.
- **Durante o congelamento:** o aluno mantém o acesso e vê um aviso na área dele. Não há cobrança, lembrete de vencimento nem aviso de atraso. As cobranças automáticas são canceladas no gateway ao congelar: o Pix Automático no Asaas e a recorrência da Appmax (cartão ou Pix). Se o gateway recusar o cancelamento, nada é alterado. Na volta, o aluno paga ou autoriza de novo pela área dele. Um pagamento que já estava em andamento e é confirmado no período soma um ciclo aos dias guardados. Avisos da Appmax que chegarem com o plano congelado não religam a recorrência, não põem o plano em atraso nem o cancelam.
- **Inativar o aluno** encerra o congelamento.

O início e o fim automáticos rodam na mesma verificação horária dos lembretes de cobrança.

## Estornos

O estorno é feito no Asaas ou na Appmax. Depois, um administrador registra o valor na gestão: perfil do aluno, "Pagamentos confirmados", botão "Registrar estorno" no pagamento. O registro não chama o gateway e nada é estornado de novo.

- **Valor:** total ou parcial, até o que falta estornar do pagamento. Num pagamento parcelado no cartão, o campo "Parcelas que ficam" calcula o estorno das outras parcelas (ex.: plano anual em 12x, 3 parcelas ficam, estorno de 9). Confira com o valor do gateway.
- **Data:** o dia do estorno, entre o pagamento e hoje.
- **Plano:** com o aluno ativo, é preciso escolher. "Encerrar o plano" inativa o aluno no mesmo passo, como "Inativar aluno" (assinatura cancelada, Pix Automático cancelado no Asaas, links revogados). "Manter o plano" não muda nada, para um acerto de valor.
- **Financeiro:** o pagamento continua no mês em que foi pago. O estorno sai das entradas recebidas do mês em que aconteceu, numa linha "Estornos de planos" com a lista de quem recebeu o dinheiro de volta. A Visão geral desconta do recebido no mês. O resultado projetado não muda, porque os meses devolvidos nunca entraram na receita contratada.
- **Gateway:** com estorno registrado, o pagamento segue pago na gestão, mesmo que o Asaas mostre a 1ª parcela como estornada. Um pagamento estornado pelo gateway sem registro continua fora das entradas, como antes; se o estorno foi só de uma parte, registre o valor e o que ficou volta a contar.
- **Comissão:** a comissão de quem vendeu o plano não muda com o estorno (decisão do usuário em 2026-12-06).
- **Desfazer:** um registro feito por engano pode ser desfeito no mesmo lugar. O valor volta a contar nas entradas; o plano e o acesso não mudam.

As proteções iniciais incluem rate limit de login em memória, comparação de senha contra hash dummy para reduzir enumeração por tempo, tokens de sessão armazenados apenas como HMAC no banco, validação de origem em POSTs, headers de segurança, respostas sem cache em autenticação/pagamentos e container sem root. Para múltiplas réplicas, substitua o rate limit em memória por Redis ou outro armazenamento compartilhado.

## Planilhas de HYROX

O painel das planilhas de HYROX (`pacelabcoaching.com/hyrox/admin`) é um serviço à parte, com banco próprio. Quem é administrador ou gerente ativo aqui entra lá com o mesmo e-mail e senha: o HYROX consulta a rota `POST /api/hyrox/admin-login`, autenticada pelo segredo `HYROX_AUTH_SHARED_SECRET`.

Na ficha de pré-inscrição, o aluno entra com a conta do app para pagar o valor de aluno. O HYROX consulta `POST /api/hyrox/student-login`, com o mesmo segredo. A rota confere a senha de uma conta de aluno, inclusive inativa, e devolve nome, e-mail, telefone, CPF e a situação do plano. A situação é a mesma de Analisar dados (`src/lib/plan-situation.ts`). O valor de aluno vale com "Em dia" ou "Cortesia ativa". Congelado, em atraso, aguardando pagamento, cancelada, sem assinatura e inativo pagam o valor cheio.

O Financeiro mostra o que o HYROX recebeu no mês (mensalidades e pré-inscrições antigas) numa linha própria, "Planilhas de HYROX", somada às entradas recebidas e ao resultado projetado, como a loja. Configure no serviço da gestão:

```text
HYROX_AUTH_SHARED_SECRET=o-mesmo-valor-configurado-no-hyrox
HYROX_FINANCE_SUMMARY_URL=https://pacelabcoaching.com/hyrox/api/internal/finance-summary
```

Sem essas variáveis, a linha do HYROX não aparece e nada muda no Financeiro.

## Lab Verão

A página do evento (`pacelabcoaching.com/lab-verao`) é outro serviço, com banco próprio, e usa a gestão para duas coisas, autenticadas pelo segredo `LAB_VERAO_AUTH_SHARED_SECRET` (o mesmo valor nos dois serviços):

- **Ficha:** o evento é só para alunos. O aluno entra com a conta do app, e o Lab Verão consulta `POST /api/lab-verao/student-login`. A rota confere a senha de uma conta de aluno e devolve nome, e-mail, telefone, CPF, se a conta está ativa e a situação do plano. Conta inativa volta com `active: false`, e a ficha avisa que a conta está inativa.
- **Painel de inscritos** (`/lab-verao/admin`): administradores e gerentes ativos entram com o mesmo e-mail e senha daqui, por `POST /api/lab-verao/admin-login`.

```text
LAB_VERAO_AUTH_SHARED_SECRET=o-mesmo-valor-configurado-no-lab-verao
```

Sem a variável, as duas rotas respondem 503 e a ficha do Lab Verão manda o aluno falar com a equipe.

## Claude (conector e Claude Duet)

A gestão é um conector remoto (MCP) do Claude. Cada pessoa da equipe conecta o próprio Claude com a própria conta da gestão, então várias contas do Claude convivem, cada uma com as permissões de quem conectou. O Claude Duet usa os conectores da conta do Claude, então acompanha e age pela mesma conexão.

- **Endereço do conector:** `https://gestao.pacelabcoaching.com/api/mcp` (o `ADMIN_APP_URL` mais `/api/mcp`). A página `Claude`, no menu da gestão, mostra o endereço com botão de copiar e os passos.
- **Conectar:** no Claude, em Conectores, adicione um conector personalizado com o endereço. Ao clicar em Conectar, abre `/oauth/autorizar`: a pessoa entra com a conta da gestão e toca em "Permitir acesso". No plano Team do Claude, quem é dono da organização adiciona o conector uma vez e cada pessoa só conecta.
- **Quem pode:** administradores, gerentes e operadores ativos. Alunos e Experts & Creators não autorizam.
- **O que faz:** as ferramentas seguem as áreas e permissões da conta (as mesmas de `canAccessFeature`, congelamento e termo). Consultas: painel do dia (atrasos, vencimentos, primeiras cobranças, termos, demandas, WhatsApp, vendas, financeiro, repasses), alunos, pagamentos, vendas, demandas, agenda, WhatsApp, financeiro e creators. Ações: cadastrar aluno, link de pagamento, congelar e descongelar, ativar e inativar aluno (só administradores), validar termo, definir vendedor, criar, atualizar e excluir demanda, responder e resolver conversa no WhatsApp, lançar e remover no financeiro (só administradores). A lista por conta aparece na página `Claude`.
- **Fora do conector:** registrar estorno, mudar plano ou valor, excluir aluno, link de redefinição de senha, equipe, permissões, configurações e repasses de creators. Continuam só pela tela.
- **Registro:** toda ação fica em "Últimas ações do Claude" (canal Claude do registro de ações do assistente), com quem pediu, quando e se deu certo. Links de pagamento e a senha temporária de um aluno cadastrado aparecem só na resposta ao Claude e não são gravados.
- **Desconectar:** cada pessoa desconecta os próprios na página `Claude`; administradores veem e desconectam os de toda a equipe. Inativar a conta corta o acesso na hora.

OAuth 2.1 com registro dinâmico de cliente e PKCE (S256). O registro aceita só os retornos do Claude (`https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback`) e HTTP no localhost (Claude Code), no máximo 20 registros por IP por hora. Código válido por 5 minutos, token de acesso de 1 hora e token de renovação de 90 dias, que gira a cada uso. Os tokens ficam no banco só como HMAC (`SESSION_SECRET`). Um token de renovação reusado depois de 60 segundos derruba a conexão inteira. Os metadados ficam em `/.well-known/oauth-protected-resource/api/mcp` e `/.well-known/oauth-authorization-server`. Não há variável nova: a migração `20261218150000_conector_claude` cria as tabelas no deploy. O código está em `src/lib/mcp/` (`oauth.ts`, `server.ts` e `tools.ts`).

## Appmax

A integração cria ou atualiza o cliente, cria o pedido e processa Pix, boleto ou cartão. O cartão é tokenizado diretamente no navegador pelo Appmax JS; número e CVV não passam pelo servidor da aplicação.

Abra `Administração > Integrações` para cadastrar ou editar a conexão. A central lista os provedores de pagamento e permite manter somente um gateway ativo por vez. O Client Secret é criptografado com AES-256-GCM no banco, nunca é retornado pela API e não pode ser visualizado novamente pela interface. Excluir a integração desativa imediatamente os pagamentos Appmax.

Variáveis necessárias:

- `INTEGRATION_ENCRYPTION_KEY`: chave estável usada para criptografar as credenciais salvas na tela de integrações.
- `APPMAX_WEBHOOK_TOKEN`: segredo próprio usado na URL do webhook.

Na tela de integração, informe o ambiente (`sandbox` ou `production`), as credenciais do merchant, o identificador usado pelo Appmax JS (`External ID`), o `App ID` opcional e se a recorrência beta está habilitada na conta.

Configure na Appmax o webhook:

```text
https://SEU_DOMINIO/api/webhooks/appmax?token=SEU_APPMAX_WEBHOOK_TOKEN
```

A Appmax não assina webhooks com HMAC. Por isso o endpoint exige o token secreto na URL, limita o payload, valida o `app_id` quando configurado, registra eventos de forma idempotente e confirma pedidos consultando a API antes de alterar a assinatura.

No sandbox, use o cartão de sucesso `4000000000000010` ou o cartão de falha `4000000000000028`, sempre com uma validade futura. Nunca coloque credenciais de produção em arquivos versionados.

Pix e cartão recebem o objeto de recorrência apenas quando a opção é habilitada na tela de integração. O boleto continua avulso. A data da próxima cobrança local passa a ser um mês após a confirmação do primeiro pagamento; a execução automática dos próximos ciclos fica sob responsabilidade da recorrência da Appmax.

## Asaas

Abra `Administração > Integrações > Asaas` e informe a API key do ambiente e um token secreto de webhook com 32 a 255 caracteres. A chave fica criptografada no banco e o token é armazenado somente como hash.

No painel do Asaas, cadastre o webhook `https://SEU_DOMINIO/api/webhooks/asaas` com o mesmo token no campo de autenticação. O endpoint valida o header `asaas-access-token`, deduplica pelo ID do evento e confirma a cobrança na API antes de liberar a assinatura.

Com o Asaas ativo, o Pix usa o fluxo de **Pix Automático**: o primeiro QR Code recebe o pagamento e o consentimento do aluno; as mensalidades seguintes são debitadas automaticamente na data configurada da assinatura. Configure também os eventos `PIX_AUTOMATIC_RECURRING_AUTHORIZATION_*` e `PIX_AUTOMATIC_RECURRING_PAYMENT_INSTRUCTION_*`, além dos eventos comuns de cobrança. A conta e a API key precisam ter acesso ao recurso Pix Automático do Asaas.

O checkout gera o QR Code Pix dentro do sistema. Para cartão, o aluno é direcionado à fatura hospedada pelo Asaas; assim, número do cartão e CVV não passam pelo servidor da aplicação.

Comece em `sandbox`, valide Pix, cartão e webhook, e só então troque para `production`. Nunca coloque API keys em arquivos versionados.
