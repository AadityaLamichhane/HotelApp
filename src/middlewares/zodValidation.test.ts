/// <reference types="bun-types" />
import { describe, expect, it } from "bun:test";
import { Writable } from "node:stream";
import path from "node:path";
import pino from "pino";
import {
  buildLoggerOptions,
  isProductionLogging,
  LOG_REDACT_PATHS,
} from "@/config/logger";
import { ERROR_CODES } from "@/utils/errorCodes";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");

describe("logger production mode and redaction", () => {
  it("treats MODE=production as production even when NODE_ENV is unset", () => {
    expect(isProductionLogging("production", undefined)).toBe(true);

    const opts = buildLoggerOptions(isProductionLogging("production", undefined));
    expect(opts.level).toBe("info");
    expect(opts.transport).toBeUndefined();
  });

  it("treats NODE_ENV=production as production even when MODE is development", () => {
    expect(isProductionLogging("development", "production")).toBe(true);

    const opts = buildLoggerOptions(isProductionLogging("development", "production"));
    expect(opts.level).toBe("info");
    expect(opts.transport).toBeUndefined();
  });

  it("enables debug level and pino-pretty outside production", () => {
    expect(isProductionLogging("development", undefined)).toBe(false);

    const opts = buildLoggerOptions(isProductionLogging("development", undefined));
    expect(opts.level).toBe("debug");
    expect(opts.transport).toBeDefined();
    expect((opts.transport as { target?: string }).target).toBe("pino-pretty");
  });

  it("redacts sensitive credential fields at top-level and nested paths", () => {
    const chunks: string[] = [];
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });

    const testLogger = pino(
      {
        level: "debug",
        redact: { paths: LOG_REDACT_PATHS, censor: "[REDACTED]" },
      },
      destination,
    );

    const secrets = [
      "TopSecretPass1!",
      "NewSecretPass2!",
      "CurrentSecretPass3!",
      "SecretIdToken4!",
      "SecretBearerToken5!",
      "Bearer AuthHeaderSecret6!",
      "SecretApiKey7!",
      "NestedHeaderApiKey8!",
    ];

    testLogger.info(
      {
        password: secrets[0],
        newPassword: secrets[1],
        currentPassword: secrets[2],
        idToken: secrets[3],
        token: secrets[4],
        authorization: secrets[5],
        apiKey: secrets[6],
        body: {
          password: secrets[0],
          idToken: secrets[3],
          apiKey: secrets[6],
        },
        req: {
          body: {
            password: secrets[0],
            currentPassword: secrets[2],
          },
          headers: {
            authorization: secrets[5],
            "x-api-key": secrets[7],
          },
        },
      },
      "credential payload test",
    );

    const output = chunks.join("");
    for (const secret of secrets) {
      expect(output).not.toContain(secret);
    }
    expect(output).toContain("[REDACTED]");
  });
});

describe("POST /api/users/signup validation logging regression", () => {
  const runSignupValidationProbe = async (mode: "production" | "development") => {
    const marker = "InertMarkerPassword123!";
    const script = `
      import { Elysia } from "elysia";
      import errorHandler from "./src/middlewares/errorHandler";
      import logger from "./src/config/logger";
      import userRoutes from "./src/modules/users/route";

      const signupRoute = userRoutes.find((r) => r.path === "users/signup");
      if (!signupRoute) throw new Error("users/signup route not found");

      const app = new Elysia();
      errorHandler(app);
      app.post("/api/users/signup", () => ({ success: true }), {
        beforeHandle: (signupRoute.validation as any).beforeHandle,
      });

      const res = await app.handle(
        new Request("http://127.0.0.1/api/users/signup", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "not-an-email", password: "${marker}" }),
        }),
      );
      const body = await res.json();
      logger.flush();
      console.log("__PROBE_RESULT__" + JSON.stringify({ status: res.status, body, level: logger.level }));
    `;

    const envVars: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && k !== "NODE_ENV" && k !== "MODE") {
        envVars[k] = v;
      }
    }
    envVars.MODE = mode;

    const proc = Bun.spawn(["bun", "-e", script], {
      cwd: REPO_ROOT,
      env: envVars,
      stdout: "pipe",
      stderr: "pipe",
    });

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    const resultLine = stdout
      .split("\n")
      .find((line) => line.startsWith("__PROBE_RESULT__"));
    const parsed = resultLine
      ? JSON.parse(resultLine.slice("__PROBE_RESULT__".length))
      : null;

    return { stdout, stderr, exitCode, parsed, marker };
  };

  it("returns 422 and never logs password marker under MODE=production (NODE_ENV unset)", async () => {
    const { stdout, stderr, exitCode, parsed, marker } =
      await runSignupValidationProbe("production");

    expect(exitCode).toBe(0);
    expect(parsed).not.toBeNull();
    expect(parsed.status).toBe(422);
    expect(parsed.level).toBe("info");
    expect(parsed.body.success).toBe(false);
    expect(parsed.body.error).toBe(ERROR_CODES.VALIDATION_ERROR);
    expect(parsed.body.message).toContain("Valid email is required");
    expect(parsed.body.details).toBeDefined();

    const combinedLogs = `${stdout}\n${stderr}`;
    expect(combinedLogs).not.toContain(marker);
    expect(combinedLogs).not.toContain("Validation failed for /api/users/signup");
  });

  it("returns 422 and never logs password marker under MODE=development while keeping path/error diagnostics", async () => {
    const { stdout, stderr, exitCode, parsed, marker } =
      await runSignupValidationProbe("development");

    expect(exitCode).toBe(0);
    expect(parsed).not.toBeNull();
    expect(parsed.status).toBe(422);
    expect(parsed.level).toBe("debug");
    expect(parsed.body.success).toBe(false);
    expect(parsed.body.error).toBe(ERROR_CODES.VALIDATION_ERROR);
    expect(parsed.body.message).toContain("Valid email is required");
    expect(parsed.body.details).toBeDefined();

    const combinedLogs = `${stdout}\n${stderr}`;
    expect(combinedLogs).not.toContain(marker);
    expect(combinedLogs).toContain("/api/users/signup");
    expect(combinedLogs).toContain("Valid email is required");
  });
});
