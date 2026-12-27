# orq-open

Aplicativo local para orquestrar agentes de IA: workflows, demandas, chat ao vivo,
conexões externas isoladas e cofre de memória. **Standalone/portable** — tudo vive
dentro da pasta do projeto; nenhum serviço ou configuração externa é tocado.

> **Plataforma:** Windows (10/11). Os scripts de início/parada, o isolamento de
> segredos (DPAPI) e a limpeza de processos assumem Windows.

## Requisitos

| Item | Para quê | Obrigatório |
| --- | --- | --- |
| Node.js >= 22 (com npm) | runtime do app e do motor | sim |
| pnpm 10 (`corepack enable pnpm`) | workspace | sim |
| Git | os agentes clonam/trabalham com repositórios | sim |
| OpenCode (`@opencode/cli`) | motor de execução dos agentes | sim — veja abaixo |
| GitHub CLI (`gh`) | conector GitHub via login no navegador | não — sem ele, use o modo token |

## Instalação (primeira vez)

```powershell
pnpm install
.\setup-motor.ps1
```

O `setup-motor.ps1` encontra o motor (em `runtime\`, `%OPENCODE_BIN%` ou no PATH,
seguindo o shim npm até o `opencode.exe` real), copia para `runtime\opencode.exe`
— que é a origem preferida do SidecarManager — e valida com `--version`. Se o
motor não existir, ele mostra o caminho: `npm install -g @opencode/cli` e rode
novamente. Com `-NoCopy`, apenas valida e reporta a origem.

**Sem o motor o app sobe normalmente, mas os agentes ficam offline** (o aviso
aparece no log e na UI; o `start.ps1` também avisa antes de subir).

## Execução

### Desenvolvimento (padrão)

```powershell
.\start.bat            # ou: pnpm dev   (Ctrl+C encerra)
.\start.ps1 -Detach    # background (aguarda health e sai; logs em data\dev.log)
.\start.ps1 -Stop      # apenas derruba tudo que o projeto deixou rodando
```

- Web (Vite): http://localhost:5173
- API (Fastify): http://127.0.0.1:3100 — bind apenas em localhost

### Produção (Web+API numa porta só)

```powershell
pnpm start             # build completo + server (Ctrl+C encerra)
.\start.bat -Prod      # idem, via script
.\start.bat -Prod -Detach   # background (logs em data\prod.log)
.\start.ps1 -Stop      # derruba
```

Nesse modo o próprio server serve o web buildado (`apps/web/dist`) em
http://127.0.0.1:3100 — mesma origem, sem Vite e sem CORS. Rotas `/api/*`
continuam tendo prioridade; o restante cai no `index.html` (SPA).

## Primeiro uso (onboarding)

Na primeira execução o app abre um onboarding obrigatório: configurar os
provedores de IA (API keys) e o cofre de memória (pasta de notas `.md`). O
projeto é **agnóstico de IA** — nenhum fornecedor/modelo vem pré-configurado.

## Portas

| Porta | Uso | Override |
| --- | --- | --- |
| 3100 | API (dev e produção; em produção também o web) | `PORT` |
| 5173 | Vite dev server | — |
| 4097 | motor OpenCode (`opencode serve`) | `ORQ_SIDECAR_PORT` |
| 4599 | mock LLM do `smoke.ps1` (não tocado pelo `start.ps1`) | — |

Conflito de porta: o `start.ps1` derruba o que o projeto deixou rodar e, se
mesmo assim algo estiver ocupando a porta, avisa e aborta.

Pastas externas dos agentes: `ORQ_ALLOW_DIRS` (lista separada por `;`) cria
regras `external_directory` de allow na config isolada do motor — para o
agente ler/escrever fora de `data\` (ex.: clones de trabalho em outra pasta).
Sem valor padrão: defina no ambiente de quem sobe o servidor, por sessão.

## Contas conectadas (GitHub)

Na aba Configurações: um tile do GitHub que abre as opções em modal — login pelo
navegador (device flow via `gh`, se instalado) ou token de acesso pessoal (fine-
grained ou clássico). O token é criptografado com DPAPI em
`data\opencode-home\.secrets\` e injetado só no processo do motor; o git do app
usa um `.gitconfig` isolado — o `.gitconfig`/credenciais pessoais do computador
não são lidos nem alterados.

## Dados e portabilidade

- `data\` — SQLite, segredos (DPAPI), home isolado do motor, logs, cofre de
  memória padrão. Ignorado pelo git.
- `runtime\` — binário do motor (colocado pelo `setup-motor.ps1`). Ignorado pelo git.
- Para levar o app a outra máquina: copie a pasta inteira (ou clone + `pnpm
  install` + `setup-motor.ps1`). **DPAPI é por usuário Windows**: segredos
  criptografados por um usuário não são decifráveis por outro — numa máquina
  nova, reconecte as contas.

## Scripts

| Comando | Ação |
| --- | --- |
| `pnpm dev` | shared build + server (tsx watch) + web (Vite) em paralelo |
| `pnpm start` | `pnpm build` + server de produção (`node dist/index.js`) |
| `pnpm build` | gera `dist/` em cada pacote (ordem topográfica) |
| `pnpm typecheck` | TypeScript strict em todo o workspace |
| `pnpm clean` | remove os `dist/` gerados |
| `.\setup-motor.ps1 [-NoCopy]` | prepara/valida o binário do motor em `runtime\` |
| `.\start.ps1 [-Detach] [-Prod] [-Stop]` | derruba o que rodar e sobe dev/produção |
| `.\smoke.ps1` | testes de fumaça com mock LLM (porta 4599) |

Testes unitários do server (Node test runner):

```powershell
cd apps/server
pnpm exec tsx --test src/*.test.ts
```

## Estrutura

- `packages/shared` — schemas zod e constantes compartilhadas (`APP_NAME`, `SCHEMA_VERSION`)
- `apps/server` — API Fastify em `127.0.0.1:3100`; em produção também serve o web buildado
- `apps/web` — React + Vite + Tailwind
- `data\`, `runtime\` — dados e runtime locais (conteúdo ignorado pelo git)
- `smoke\` — suite de fumaça com mock LLM

## Princípios

- **Standalone/portable:** nada fora da pasta do projeto; sem serviços ou configurações externas.
- **Agnóstico de IA:** nenhum fornecedor/modelo pré-configurado. Integrações futuras devem entrar
  por configuração local, sem acoplar nenhum provedor ao código.
- **Isolamento de segredos:** tokens nunca aparecem em HTTP/logs/SQLite/Obsidian; no Windows,
  DPAPI (CurrentUser) + injeção só no processo do motor.
