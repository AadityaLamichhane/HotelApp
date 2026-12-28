/// <reference types="bun-types" />
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Elysia } from "elysia";
import { OAuth2Client } from "google-auth-library";
import db from "@/config/db";
import env from "@/config/env";
import checkAuthentication from "@/middlewares/checkAuthentication";
import errorHandler from "@/middlewares/errorHandler";
import { ERROR_CODES } from "@/utils/errorCodes";
import { hashPassword } from "@/utils/hashPassword";
import Token from "@/utils/token";
import userRoutes from "./route";
import schema from "./schema";
import userService from "./service";

type UserRecord = {
  id: number;
  email: string;
  passwordHash: string | null;
  emailVerified: boolean;
  tokenVersion: number;
  name: string | null;
  avatarUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type OAuthAccountRecord = {
  id: number;
  userId: number;
  provider: string;
  providerAccountId: string;
  email: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type ColumnFilter = Record<string, unknown>;

const extractFilters = (expr: unknown, out: ColumnFilter = {}): ColumnFilter => {
  if (!expr || typeof expr !== "object") return out;
  const chunks = (expr as { queryChunks?: unknown[] }).queryChunks;
  if (!Array.isArray(chunks)) return out;

  let pendingColumn: string | null = null;
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== "object") continue;
    const rec = chunk as Record<string, unknown>;
    if (Array.isArray(rec.queryChunks)) {
      extractFilters(chunk, out);
      continue;
    }
    if (typeof rec.name === "string" && "table" in rec) {
      pendingColumn = rec.name;
      continue;
    }
    if ("value" in rec && !Array.isArray(rec.value) && pendingColumn) {
      out[pendingColumn] = rec.value;
      pendingColumn = null;
    }
  }
  return out;
};

const toCamel: Record<string, string> = {
  id: "id",
  email: "email",
  password_hash: "passwordHash",
  email_verified: "emailVerified",
  token_version: "tokenVersion",
  name: "name",
  avatar_url: "avatarUrl",
  created_at: "createdAt",
  updated_at: "updatedAt",
  user_id: "userId",
  provider: "provider",
  provider_account_id: "providerAccountId",
};

const matchesFilters = (row: Record<string, unknown>, filters: ColumnFilter): boolean => {
  for (const [col, val] of Object.entries(filters)) {
    const key = toCamel[col] ?? col;
    if (row[key] !== val) return false;
  }
  return true;
};

const projectRow = (row: Record<string, unknown>, projection?: Record<string, unknown>) => {
  if (!projection) return { ...row };
  const result: Record<string, unknown> = {};
  for (const [alias, col] of Object.entries(projection)) {
    const colName =
      col && typeof col === "object" && "name" in col
        ? String((col as { name: string }).name)
        : alias;
    const key = toCamel[colName] ?? alias;
    result[alias] = row[key];
  }
  return result;
};

const isSqlChunk = (val: unknown): boolean =>
  Boolean(val && typeof val === "object" && Array.isArray((val as { queryChunks?: unknown[] }).queryChunks));

class InMemoryAuthDb {
  users: UserRecord[] = [];
  oauthAccounts: OAuthAccountRecord[] = [];
  nextUserId = 1;
  nextOAuthId = 1;
  failNextOAuthInsert = false;

  createExecutor(): {
    select: (projection?: Record<string, unknown>) => unknown;
    insert: (table: unknown) => unknown;
    update: (table: unknown) => unknown;
    transaction: <T>(fn: (tx: unknown) => Promise<T>) => Promise<T>;
  } {
    const self = this;

    const select = (projection?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        let filters: ColumnFilter = {};
        const run = async () => {
          const source =
            table === schema.usersSchema
              ? self.users
              : table === schema.oauthAccountsSchema
                ? self.oauthAccounts
                : [];
          return source
            .filter((row) => matchesFilters(row as Record<string, unknown>, filters))
            .map((row) => projectRow(row as Record<string, unknown>, projection));
        };
        const builder: any = {
          where: (expr: unknown) => {
            filters = extractFilters(expr);
            return builder;
          },
          limit: (n: number) => ({
            then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
              run()
                .then((rows) => rows.slice(0, n))
                .then(resolve, reject),
          }),
          then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
            run().then(resolve, reject),
        };
        return builder;
      },
    });

    const insert = (table: unknown) => ({
      values: (vals: Record<string, unknown>) => {
        let ignoreConflict = false;
        const execute = async (projection?: Record<string, unknown>) => {
          const now = new Date();
          if (table === schema.usersSchema) {
            const exists = self.users.some((u) => u.email === vals.email);
            if (exists) {
              if (ignoreConflict) return [];
              throw new Error("duplicate key value violates unique constraint users_email_unique");
            }
            const record: UserRecord = {
              id: self.nextUserId++,
              email: String(vals.email),
              passwordHash: (vals.passwordHash as string | null | undefined) ?? null,
              emailVerified: Boolean(vals.emailVerified ?? false),
              tokenVersion: Number(vals.tokenVersion ?? 0),
              name: (vals.name as string | null | undefined) ?? null,
              avatarUrl: (vals.avatarUrl as string | null | undefined) ?? null,
              createdAt: now,
              updatedAt: now,
            };
            self.users.push(record);
            return [projectRow(record as Record<string, unknown>, projection)];
          }
          if (table === schema.oauthAccountsSchema) {
            if (self.failNextOAuthInsert) {
              self.failNextOAuthInsert = false;
              throw new Error("simulated oauth_accounts insert failure");
            }
            const conflict = self.oauthAccounts.some(
              (a) =>
                (a.provider === vals.provider && a.providerAccountId === vals.providerAccountId) ||
                (a.userId === vals.userId && a.provider === vals.provider),
            );
            if (conflict) {
              if (ignoreConflict) return [];
              throw new Error("duplicate key value violates unique constraint oauth_accounts");
            }
            const record: OAuthAccountRecord = {
              id: self.nextOAuthId++,
              userId: Number(vals.userId),
              provider: String(vals.provider),
              providerAccountId: String(vals.providerAccountId),
              email: (vals.email as string | null | undefined) ?? null,
              createdAt: now,
              updatedAt: now,
            };
            self.oauthAccounts.push(record);
            return [projectRow(record as Record<string, unknown>, projection)];
          }
          return [];
        };

        const chain: any = {
          onConflictDoNothing: () => {
            ignoreConflict = true;
            return chain;
          },
          returning: (projection?: Record<string, unknown>) => execute(projection),
          then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
            execute().then(resolve, reject),
        };
        return chain;
      },
    });

    const update = (table: unknown) => ({
      set: (patch: Record<string, unknown>) => ({
        where: (expr: unknown) => {
          const filters = extractFilters(expr);
          const execute = async (projection?: Record<string, unknown>) => {
            if (table !== schema.usersSchema) return [];
            const updated: Record<string, unknown>[] = [];
            for (const row of self.users) {
              if (!matchesFilters(row as Record<string, unknown>, filters)) continue;
              for (const [k, v] of Object.entries(patch)) {
                if (k === "tokenVersion" && isSqlChunk(v)) {
                  row.tokenVersion += 1;
                } else {
                  (row as Record<string, unknown>)[k] = v;
                }
              }
              updated.push(projectRow(row as Record<string, unknown>, projection));
            }
            return updated;
          };
          return {
            returning: (projection?: Record<string, unknown>) => execute(projection),
            then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
              execute().then(resolve, reject),
          };
        },
      }),
    });

    const transaction = async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const usersSnapshot = self.users.map((u) => ({ ...u }));
      const oauthSnapshot = self.oauthAccounts.map((a) => ({ ...a }));
      const nextUserIdSnapshot = self.nextUserId;
      const nextOAuthIdSnapshot = self.nextOAuthId;
      try {
        return await fn(self.createExecutor());
      } catch (err) {
        self.users = usersSnapshot;
        self.oauthAccounts = oauthSnapshot;
        self.nextUserId = nextUserIdSnapshot;
        self.nextOAuthId = nextOAuthIdSnapshot;
        throw err;
      }
    };

    return { select, insert, update, transaction };
  }
}

const buildUsersApp = () => {
  const app = new Elysia();
  errorHandler(app);

  for (const route of userRoutes) {
    const beforeHooks: Array<(ctx: any) => unknown> = [];
    if (route.authorization) {
      beforeHooks.push(async (ctx: any) => {
        await checkAuthentication(ctx, []);
      });
    }
    if (route.validation && "beforeHandle" in route.validation) {
      beforeHooks.push(route.validation.beforeHandle as any);
    }

    const hooks: Record<string, unknown> = {};
    if (beforeHooks.length > 0) {
      hooks.beforeHandle = async (ctx: any) => {
        for (const fn of beforeHooks) {
          const res = await fn(ctx);
          if (res !== undefined) return res;
        }
      };
    }

    (app as any)[route.method](
      `/api/${route.path}`,
      async (ctx: any) => {
        const req = {
          ...ctx,
          body: ctx.body,
          query: ctx.query,
          params: ctx.params,
          headers: ctx.headers,
          path: ctx.path,
          user: ctx.user,
        };
        const data = await route.controller(req);
        return { success: true, data, message: "SUCCESS" };
      },
      hooks,
    );
  }

  return app;
};

describe("OAuth pre-registration takeover protection & tokenVersion", () => {
  let fakeDb: InMemoryAuthDb;
  let spies: Array<{ mockRestore: () => void }>;
  let prevJwtSecret: string;
  let prevGoogleClientIds: string;

  beforeEach(() => {
    fakeDb = new InMemoryAuthDb();
    spies = [];
    prevJwtSecret = env.JWT_SECRET;
    prevGoogleClientIds = env.GOOGLE_CLIENT_IDS;
    env.JWT_SECRET = "test-jwt-secret-for-oauth-linking";
    env.GOOGLE_CLIENT_IDS = "test-google-client-id";

    const exec = fakeDb.createExecutor();
    spies.push(
      spyOn(db, "select").mockImplementation(exec.select as any),
      spyOn(db, "insert").mockImplementation(exec.insert as any),
      spyOn(db, "update").mockImplementation(exec.update as any),
      spyOn(db, "transaction").mockImplementation(exec.transaction as any),
      spyOn(OAuth2Client.prototype, "verifyIdToken").mockImplementation((async () => ({
        getPayload: () => ({
          sub: "google-sub-victim-1",
          email: "test-user@example.com",
          email_verified: true,
          name: "Verified Owner",
          picture: "https://example.com/avatar.png",
        }),
      })) as any),
    );
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    env.JWT_SECRET = prevJwtSecret;
    env.GOOGLE_CLIENT_IDS = prevGoogleClientIds;
  });

  it("clears unverified passwordHash and invalidates pre-signup JWT on verified Google OAuth link", async () => {
    const app = buildUsersApp();
    const requestJson = async (path: string, init?: RequestInit) => {
      const resp = await app.handle(new Request(`http://localhost${path}`, init));
      return { status: resp.status, body: (await resp.json()) as Record<string, any> };
    };

    // 1. Unverified password signup
    const signupResp = await requestJson("/api/users/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "test-user@example.com", password: "TestPassword123!" }),
    });
    expect(signupResp.status).toBe(200);
    const preSignupToken = signupResp.body.data.token as string;
    const signupUserId = signupResp.body.data.user.id as number;
    expect(preSignupToken).toBeTruthy();
    expect(fakeDb.users[0]?.emailVerified).toBe(false);
    expect(fakeDb.users[0]?.tokenVersion).toBe(0);

    // Pre-signup JWT works before OAuth link
    const meBefore = await requestJson("/api/users/me", {
      method: "GET",
      headers: { Authorization: `Bearer ${preSignupToken}` },
    });
    expect(meBefore.status).toBe(200);
    expect(meBefore.body.data.id).toBe(signupUserId);

    // 2. Verified Google OAuth login for the same email
    const oauthResp = await requestJson("/api/users/oauth/google", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: "inert-test-google-id-token" }),
    });
    expect(oauthResp.status).toBe(200);
    expect(oauthResp.body.data.user.id).toBe(signupUserId);
    expect(oauthResp.body.data.isNewUser).toBe(false);
    const oauthToken = oauthResp.body.data.token as string;
    expect(oauthToken).toBeTruthy();

    // User row was updated atomically
    expect(fakeDb.users[0]?.passwordHash).toBeNull();
    expect(fakeDb.users[0]?.emailVerified).toBe(true);
    expect(fakeDb.users[0]?.tokenVersion).toBe(1);
    expect(fakeDb.oauthAccounts).toHaveLength(1);

    // 3. Pre-registered password login must now be rejected with AUTH_ACCOUNT_USES_GOOGLE (HTTP 401)
    const loginResp = await requestJson("/api/users/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "test-user@example.com", password: "TestPassword123!" }),
    });
    expect(loginResp.status).toBe(401);
    expect(loginResp.body.error).toBe(ERROR_CODES.AUTH_ACCOUNT_USES_GOOGLE);

    // email-lookup now reports hasPassword: false
    const lookupResp = await requestJson("/api/users/email-lookup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "test-user@example.com" }),
    });
    expect(lookupResp.status).toBe(200);
    expect(lookupResp.body.data).toEqual({ exists: true, hasPassword: false });

    // 4. Pre-signup JWT must now be rejected (stale tokenVersion)
    const meWithStaleJwt = await requestJson("/api/users/me", {
      method: "GET",
      headers: { Authorization: `Bearer ${preSignupToken}` },
    });
    expect(meWithStaleJwt.status).toBe(401);
    expect(meWithStaleJwt.body.error).toBe(ERROR_CODES.TOKEN_INVALID);

    // 5. New OAuth JWT with rotated tokenVersion succeeds
    const meWithOAuthJwt = await requestJson("/api/users/me", {
      method: "GET",
      headers: { Authorization: `Bearer ${oauthToken}` },
    });
    expect(meWithOAuthJwt.status).toBe(200);
    expect(meWithOAuthJwt.body.data.id).toBe(signupUserId);
  });

  it("preserves passwordHash and tokenVersion when linking Google OAuth to an already verified user", async () => {
    const app = buildUsersApp();
    const requestJson = async (path: string, init?: RequestInit) => {
      const resp = await app.handle(new Request(`http://localhost${path}`, init));
      return { status: resp.status, body: (await resp.json()) as Record<string, any> };
    };

    const passwordHash = await hashPassword("VerifiedPass123!");
    const now = new Date();
    fakeDb.users.push({
      id: 1,
      email: "test-user@example.com",
      passwordHash,
      emailVerified: true,
      tokenVersion: 0,
      name: "Existing Verified User",
      avatarUrl: null,
      createdAt: now,
      updatedAt: now,
    });
    fakeDb.nextUserId = 2;

    const existingJwt = await Token.sign(
      { id: 1, email: "test-user@example.com", role: "user", tokenVersion: 0 },
      "7d",
    );

    const oauthResp = await requestJson("/api/users/oauth/google", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: "inert-test-google-id-token" }),
    });
    expect(oauthResp.status).toBe(200);
    expect(oauthResp.body.data.isNewUser).toBe(false);

    // Password and tokenVersion are preserved
    expect(fakeDb.users[0]?.passwordHash).toBe(passwordHash);
    expect(fakeDb.users[0]?.tokenVersion).toBe(0);

    // Password login still works
    const loginResp = await requestJson("/api/users/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "test-user@example.com", password: "VerifiedPass123!" }),
    });
    expect(loginResp.status).toBe(200);

    // Pre-existing JWT still works
    const meResp = await requestJson("/api/users/me", {
      method: "GET",
      headers: { Authorization: `Bearer ${existingJwt}` },
    });
    expect(meResp.status).toBe(200);
    expect(meResp.body.data.id).toBe(1);
  });

  it("rolls back the users update if inserting oauth_accounts fails", async () => {
    const passwordHash = await hashPassword("TestPassword123!");
    const now = new Date();
    fakeDb.users.push({
      id: 1,
      email: "test-user@example.com",
      passwordHash,
      emailVerified: false,
      tokenVersion: 0,
      name: null,
      avatarUrl: null,
      createdAt: now,
      updatedAt: now,
    });
    fakeDb.nextUserId = 2;
    fakeDb.failNextOAuthInsert = true;

    await expect(
      userService.findOrCreateOAuthUser({
        provider: "google",
        providerAccountId: "google-sub-victim-1",
        email: "test-user@example.com",
        emailVerified: true,
        name: "Verified Owner",
        avatarUrl: null,
      }),
    ).rejects.toThrow("simulated oauth_accounts insert failure");

    // Rolled back: user is not locked out without an OAuth link
    expect(fakeDb.users[0]?.passwordHash).toBe(passwordHash);
    expect(fakeDb.users[0]?.emailVerified).toBe(false);
    expect(fakeDb.users[0]?.tokenVersion).toBe(0);
    expect(fakeDb.oauthAccounts).toHaveLength(0);
  });

  it("allows admin tokens without querying users.tokenVersion and rejects user tokens missing tokenVersion", async () => {
    const adminToken = await Token.sign(
      { id: 999, email: "admin@example.com", role: "admin" },
      "7d",
    );
    const adminReq: any = { headers: new Headers({ authorization: `Bearer ${adminToken}` }) };
    const decodedAdmin = await checkAuthentication(adminReq, ["admin"]);
    expect(decodedAdmin.role).toBe("admin");
    expect(adminReq.user.id).toBe(999);

    const legacyUserToken = await Token.sign(
      { id: 1, email: "legacy@example.com", role: "user" },
      "7d",
    );
    const legacyReq: any = { headers: new Headers({ authorization: `Bearer ${legacyUserToken}` }) };
    await expect(checkAuthentication(legacyReq, [])).rejects.toMatchObject({
      code: ERROR_CODES.TOKEN_INVALID,
      status: 401,
    });
  });
});
