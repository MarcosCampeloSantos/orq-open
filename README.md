# orq-open

Skeleton inicial standalone/portable: todo o projeto vive dentro desta pasta (`D:\Projetos\orq-open`).
Nenhum provedor de IA é pré-configurado — o projeto é agnóstico quanto a IA.

## Requisitos

- Node.js >= 22
- pnpm (habilitado via corepack: `corepack enable pnpm`)

## Instalação

```sh
pnpm install
```

## Execução (desenvolvimento)

```sh
pnpm dev
```

- API (Fastify): http://127.0.0.1:3100 — bind apenas em localhost, rota `GET /api/health`
- Web (Vite): http://localhost:5173 — proxy `/api` → `127.0.0.1:3100`
- CORS do servidor liberado apenas para as origens do dev server local

## Outros scripts

| Script | Ação |
| --- | --- |
| `pnpm build` | Gera `dist/` em cada pacote (ordem topográfica) |
| `pnpm typecheck` | TypeScript strict em todo o workspace |
| `pnpm clean` | Remove os `dist/` gerados |

## Estrutura

- `packages/shared` — constantes compartilhadas (`APP_NAME`, `SCHEMA_VERSION`)
- `apps/server` — API Fastify em `127.0.0.1:3100`
- `apps/web` — React + Vite + Tailwind
- `data/`, `runtime/` — dados e runtime locais (conteúdo ignorado pelo git)

## Princípios

- **Standalone/portable:** nada fora da pasta do projeto; sem serviços ou configurações externas.
- **Agnóstico de IA:** nenhum fornecedor/modelo pré-configurado. Integrações futuras devem entrar
  por configuração local, sem acoplar nenhum provedor ao código.
