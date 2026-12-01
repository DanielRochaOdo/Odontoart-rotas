import { z } from "zod";

const environmentSchema = z.object({
  DB_HOST: z.string().min(1),
  DB_PORT: z.coerce.number().int().min(1).max(65535),
  DB_NAME: z.string().min(1),
  DB_USER: z.string().min(1),
  DB_PASSWORD: z.string().min(1),
  DB_RUNTIME_ROLE: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
  HOST: z.string().min(1),
  PORT: z.coerce.number().int().min(1).max(65535),
  PG_POOL_MAX: z.coerce.number().int().min(1),
  APP_ORIGIN: z.string().url().transform((value) => new URL(value).origin),
  AUTH_COOKIE_SECURE: z.enum(["true", "false"]).transform((value) => value === "true"),
  AUTH_SESSION_TTL_SECONDS: z.coerce.number().int().min(1800).max(2592000),
});

export const config = environmentSchema.parse(process.env);
