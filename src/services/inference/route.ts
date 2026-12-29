import path from "node:path";
import { z } from "zod";
import { BACKEND_IDS } from "@/domain/types";
import type { AdapterBackendConfig, AdapterDiagnoseInput } from "./types";

export const RouteSchema = z
  .object({
    backendId: z.enum(BACKEND_IDS),
    projectIds: z.array(z.string().min(1).max(64)).min(1),
    destination: z
      .string()
      .min(1)
      .max(200)
      .refine((v) => v.trim() === v),
    socketPath: z
      .string()
      .refine((v) => path.isAbsolute(v) && path.normalize(v) === v && !v.includes("\0")),
  })
  .strict();

export function routeMatches(cfg: AdapterBackendConfig, input: AdapterDiagnoseInput): boolean {
  const route = cfg.route;
  return (
    !!route &&
    route.backendId === cfg.id &&
    route.destination === cfg.defaultDestination &&
    route.destination === input.destination &&
    route.projectIds.includes(input.projectId)
  );
}
