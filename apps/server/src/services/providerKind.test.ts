import test from "node:test";
import assert from "node:assert/strict";

import { inferProviderKind } from "./providerKind.js";

// baseUrl válida decide pelo hostname (loopback/privado -> local; público ->
// cloud, mesmo com id que sugere o contrário). Sem baseUrl utilizável, vale a
// heurística legado por id.

test("127.0.0.1 -> local (id 'basalt' não vira cloud)", () => {
  assert.equal(inferProviderKind("basalt", "http://127.0.0.1:8080/v1"), "local");
});

test("localhost -> local", () => {
  assert.equal(inferProviderKind("meu-srv", "http://localhost:11434/v1"), "local");
});

test("192.168.x.x -> local", () => {
  assert.equal(inferProviderKind("lan", "http://192.168.1.20:8000/v1"), "local");
});

test("172.16.x.x -> local (faixa RFC1918 172.16/12)", () => {
  assert.equal(inferProviderKind("lan-172", "http://172.16.0.5:8000/v1"), "local");
});

test("172.32.x.x -> cloud (fora da faixa 172.16/12)", () => {
  assert.equal(inferProviderKind("pub-172", "http://172.32.0.1:8000/v1"), "cloud");
});

test("hostname público com id 'vllm' -> cloud (baseUrl vence o id)", () => {
  assert.equal(inferProviderKind("vllm", "https://vllm.empresa.com/v1"), "cloud");
});

test("api.openai.com -> cloud", () => {
  assert.equal(inferProviderKind("custom", "https://api.openai.com/v1"), "cloud");
});

test("sem baseUrl: 'ollama-cloud' -> cloud (heurística por id)", () => {
  assert.equal(inferProviderKind("ollama-cloud", null), "cloud");
});

test("sem baseUrl: 'lmstudio' -> local (heurística por id)", () => {
  assert.equal(inferProviderKind("lmstudio", null), "local");
});

test("bordos: 0.0.0.0, [::1], *.local -> local; URL inválida cai no id", () => {
  assert.equal(inferProviderKind("srv", "http://0.0.0.0:8000/v1"), "local");
  assert.equal(inferProviderKind("srv", "http://[::1]:8000/v1"), "local");
  assert.equal(inferProviderKind("srv", "http://nas.local:8000/v1"), "local");
  assert.equal(inferProviderKind("vllm", "http://[invalido"), "local");
});
