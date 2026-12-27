import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";

import { registerWebStatic, webDistDir } from "./webStatic.js";

// Modo produção (Fastify servindo apps/web/dist): estático manual + fallback
// de SPA. Testes com inject (não sobe porta). Pastas temporárias apagadas no
// finally.

function makeDist(): string {
  const dist = mkdtempSync(join(tmpdir(), "orq-webdist-"));
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(dist, "index.html"), "<html><body>index-orq</body></html>");
  writeFileSync(join(dist, "assets", "app-abc123.js"), "console.log('bundle-orq');");
  writeFileSync(join(dist, "style-main.css"), "body{margin:0}");
  return dist;
}

async function buildServer(dist: string) {
  const server = Fastify();
  server.get("/api/health", async () => ({ ok: true }));
  const registered = registerWebStatic(server, dist);
  await server.ready();
  return { server, registered };
}

test("registerWebStatic: false quando não há index.html (dev sem build)", () => {
  const dist = mkdtempSync(join(tmpdir(), "orq-webdist-vazio-"));
  try {
    const server = Fastify();
    assert.equal(registerWebStatic(server, dist), false);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test("GET / serve o index.html com content-type html e cache no-cache", async () => {
  const dist = makeDist();
  try {
    const { server, registered } = await buildServer(dist);
    assert.equal(registered, true);
    const res = await server.inject({ method: "GET", url: "/" });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers["content-type"] ?? "", /text\/html/);
    assert.equal(res.headers["cache-control"], "no-cache");
    assert.ok(res.body.includes("index-orq"));
    await server.close();
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test("assets com hash: content-type certo + cache imutável; css fora de assets não é", async () => {
  const dist = makeDist();
  try {
    const { server } = await buildServer(dist);
    const js = await server.inject({ method: "GET", url: "/assets/app-abc123.js" });
    assert.equal(js.statusCode, 200);
    assert.match(js.headers["content-type"] ?? "", /text\/javascript/);
    assert.equal(js.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.ok(js.body.includes("bundle-orq"));

    const css = await server.inject({ method: "GET", url: "/style-main.css" });
    assert.equal(css.statusCode, 200);
    assert.match(css.headers["content-type"] ?? "", /text\/css/);
    assert.equal(css.headers["cache-control"], "no-cache");
    await server.close();
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test("fallback de SPA: rota client-side desconhecida recebe o index.html", async () => {
  const dist = makeDist();
  try {
    const { server } = await buildServer(dist);
    const res = await server.inject({ method: "GET", url: "/agente/123/config" });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers["content-type"] ?? "", /text\/html/);
    assert.ok(res.body.includes("index-orq"));
    await server.close();
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test("/api tem prioridade: health é JSON e rota api inexistente dá 404 JSON (não o html)", async () => {
  const dist = makeDist();
  try {
    const { server } = await buildServer(dist);
    const health = await server.inject({ method: "GET", url: "/api/health" });
    assert.equal(health.statusCode, 200);
    assert.match(health.headers["content-type"] ?? "", /application\/json/);
    assert.equal(health.json().ok, true);

    const api404 = await server.inject({ method: "GET", url: "/api/nada" });
    assert.equal(api404.statusCode, 404);
    assert.match(api404.headers["content-type"] ?? "", /application\/json/);
    assert.ok(!api404.body.includes("index-orq"), "404 da API não pode virar html");
    await server.close();
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test("asset inexistente em /assets dá 404 JSON (não o fallback html)", async () => {
  const dist = makeDist();
  try {
    const { server } = await buildServer(dist);
    const res = await server.inject({ method: "GET", url: "/assets/sumiou.js" });
    assert.equal(res.statusCode, 404);
    assert.match(res.headers["content-type"] ?? "", /application\/json/);
    assert.ok(!res.body.includes("index-orq"));
    await server.close();
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test("travessia de diretório codificada (%2e%2e) é bloqueada", async () => {
  const outside = mkdtempSync(join(tmpdir(), "orq-webdist-fora-"));
  const dist = join(outside, "webdist");
  try {
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(outside, "segredo.txt"), "nao-deveria-vazar");
    writeFileSync(join(dist, "index.html"), "<html>index-orq</html>");

    const { server } = await buildServer(dist);
    const res = await server.inject({ method: "GET", url: "/%2e%2e%2fsegredo.txt" });
    assert.equal(res.statusCode, 404);
    assert.ok(!res.body.includes("nao-deveria-vazar"), "arquivo fora do dist não pode vazar");

    // Variação sem codificação: a URL normaliza os dotted segments antes do
    // handler — o caminho que sobra ainda fica dentro do dist (404 aqui).
    const res2 = await server.inject({ method: "GET", url: "/../segredo.txt" });
    assert.ok(!res2.body.includes("nao-deveria-vazar"));
    await server.close();
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("webDistDir aponta para apps/web/dist da raiz", () => {
  const root = mkdtempSync(join(tmpdir(), "orq-root-"));
  try {
    const dist = webDistDir(root);
    assert.ok(dist.endsWith(join("apps", "web", "dist")), dist);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
