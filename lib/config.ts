import { createPrivateKey } from "node:crypto";
import { z } from "zod";

const httpsEndpoint = z.url().refine((value) => {
  const url = URL.parse(value);
  return (
    url !== null &&
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
});
const environment = z.object({
  APP_ID: z.string().regex(/^[1-9]\d{0,15}$/),
  PRIVATE_KEY: z.string().min(1).max(20_000),
  WEBHOOK_SECRET: z
    .string()
    .refine(
      (secret) =>
        Buffer.byteLength(secret) >= 32 && Buffer.byteLength(secret) <= 1024,
    ),
  STATELY_VIZ_REVIEW_REPOSITORY_ID: z.union([z.string().regex(/^[1-9]\d{0,14}$/), z.literal("")]).optional(),
  STATELY_VIZ_BROWSER_REPLAY: z.literal("1").or(z.literal("")).optional(),
  STATELY_VIZ_FLOW_LINKS: z.literal("1").or(z.literal("")).optional(),
  STATELY_VIZ_REVIEW_MODEL: z.string().trim().max(100).optional(),
  OPENAI_API_KEY: z.string().trim().max(1024).optional(),
  AI_GATEWAY_API_KEY: z.string().trim().max(1024).optional(),
  STATELY_DOCUMENTATION_WEBHOOK_URL: z
    .union([httpsEndpoint, z.literal("")])
    .optional(),
  STATELY_PR_REVIEW_WEBHOOK_URL: z
    .union([httpsEndpoint, z.literal("")])
    .optional(),
});

export function readConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = environment.safeParse(env);
  // Never include validation inputs or private-key parser errors in diagnostics.
  if (!parsed.success) throw new Error("Invalid GitHub App configuration");
  const model = parsed.data.STATELY_VIZ_REVIEW_MODEL;
  if (parsed.data.STATELY_VIZ_REVIEW_REPOSITORY_ID &&
      (!model || (!model.startsWith("openai/") && !parsed.data.OPENAI_API_KEY)))
    throw new Error("Invalid GitHub App configuration");
  const config = {
    ...parsed.data,
    PRIVATE_KEY: parsed.data.PRIVATE_KEY.trim().startsWith("-----BEGIN")
      ? parsed.data.PRIVATE_KEY.replace(/\\n/g, "\n")
      : Buffer.from(parsed.data.PRIVATE_KEY, "base64").toString("utf8"),
  };
  try {
    const key = createPrivateKey(config.PRIVATE_KEY);
    if (
      key.asymmetricKeyType !== "rsa" ||
      (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
    )
      throw new Error("Invalid key");
  } catch {
    throw new Error("Invalid GitHub App configuration");
  }
  return config;
}
export type Config = ReturnType<typeof readConfig>;
