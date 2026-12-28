import pino, { type LoggerOptions } from "pino";
import env from "./env";

const REDACTED_KEYS = [
  "password",
  "newPassword",
  "currentPassword",
  "passwordHash",
  "password_hash",
  "idToken",
  "id_token",
  "token",
  "accessToken",
  "refreshToken",
  "authorization",
  "Authorization",
  "apiKey",
  "secret",
  "jwt",
] as const;

const REDACTED_BRACKET_KEYS = ['["x-api-key"]', '["X-API-Key"]'] as const;

export const LOG_REDACT_PATHS: string[] = [
  ...REDACTED_KEYS.flatMap((key) => [key, `*.${key}`, `*.*.${key}`]),
  ...REDACTED_BRACKET_KEYS.flatMap((key) => [key, `*${key}`, `*.*${key}`]),
];

export const isProductionLogging = (
  mode: string | undefined = env.MODE,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): boolean => mode === "production" || nodeEnv === "production";

export const buildLoggerOptions = (isProduction: boolean): LoggerOptions => ({
  level: isProduction ? "info" : "debug",
  redact: {
    paths: LOG_REDACT_PATHS,
    censor: "[REDACTED]",
  },
  transport: !isProduction
    ? {
        target: "pino-pretty",
        options: { colorize: true },
      }
    : undefined,
});

const logger = pino(buildLoggerOptions(isProductionLogging()));

export default logger;
