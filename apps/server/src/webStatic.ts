import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import type { FastifyInstance } from "fastify";

// Modo produção: o próprio Fastify serve o build do web (apps/web/dist) —
// Web+API na mesma origem (http://127.0.0.1:3100), sem Vite e sem CORS.
//
// Estático servido manualmente (sem plugin externo): o projeto mantém o
// mínimo de dependências e o cenário é simples (arquivos já buildados,
// single-user, localhost). As rotas /api/* são registradas antes e têm
// prioridade no router (segmentos estáticos vencem curinga); o curinga
// cobre o resto com fallback de SPA.

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

// apps/web/dist a partir da raiz do projeto (mesma convenção de db/index.ts:
// funciona tanto rodando em src/ (tsx) quanto em dist/ (node)).
export function webDistDir(projectRoot: string): string {
  return join(projectRoot, "apps", "web", "dist");
}

function contentTypeFor(filePath: string): string {
  return CONTENT_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

// Registra o curinga estático se (e só se) o web já foi buildado. Retorna se
// registrou — em dev sem build, o Vite continua sendo a UI normalmente.
export function registerWebStatic(server: FastifyInstance, distDir: string): boolean {
  const indexHtmlPath = join(distDir, "index.html");
  if (!existsSync(indexHtmlPath)) return false;

  const root = resolve(distDir);
  // index.html lido uma vez no registro (o build é feito antes de subir).
  const indexHtml = readFileSync(indexHtmlPath);

  server.get("/*", (request, reply) => {
    const rawUrl = request.raw.url ?? "/";
    let pathname: string;
    try {
      // decode só depois do parse: %2e%2e não é "dotted segment" para a URL,
      // então a travessia chega aqui codificada e é barrada pelo resolve.
      pathname = decodeURIComponent(new URL(rawUrl, "http://internal").pathname);
    } catch {
      return reply.code(400).send({ error: "caminho inválido" });
    }

    // Travessia de diretório: o caminho resolvido tem que ficar dentro do dist.
    const filePath = resolve(join(root, pathname));
    if (filePath !== root && !filePath.startsWith(root + sep)) {
      return reply.code(404).send({ error: "arquivo não encontrado" });
    }

    if (existsSync(filePath) && statSync(filePath).isFile()) {
      // Assets do Vite levam hash no nome -> cache imutável de 1 ano; o
      // resto (index.html e afins) nunca é cacheado de forma agressiva.
      const isAsset = pathname.startsWith("/assets/");
      reply
        .type(contentTypeFor(filePath))
        .header(
          "cache-control",
          isAsset ? "public, max-age=31536000, immutable" : "no-cache",
        )
        .send(readFileSync(filePath));
      return;
    }

    // Fallback de SPA: qualquer GET fora de /api e /assets recebe o
    // index.html (permite rotas client-side); o resto é 404 JSON.
    if (
      request.method === "GET" &&
      !pathname.startsWith("/api") &&
      !pathname.startsWith("/assets/")
    ) {
      return reply
        .type("text/html; charset=utf-8")
        .header("cache-control", "no-cache")
        .send(indexHtml);
    }
    return reply.code(404).send({ error: "arquivo não encontrado" });
  });

  return true;
}
