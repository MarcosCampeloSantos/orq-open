import { z } from "zod";

// Resumo de saúde para a aba Status: Fastify + side-car (sem paths internos nem senha).
export const serverStatusSchema = z.object({
  app: z.object({
    name: z.string(),
    schemaVersion: z.number().int(),
  }),
  server: z.object({
    ok: z.literal(true),
    uptimeSec: z.number().nonnegative(),
  }),
  sidecar: z.object({
    running: z.boolean(),
    ready: z.boolean(),
    version: z.string().nullable(),
    pid: z.number().nullable(),
    lastError: z.string().nullable(),
  }),
  counts: z.object({
    providers: z.number().int().nonnegative(),
    agents: z.number().int().nonnegative(),
    demands: z.number().int().nonnegative(),
    tasks: z.number().int().nonnegative(),
  }),
});
export type ServerStatus = z.infer<typeof serverStatusSchema>;
