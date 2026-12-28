/// <reference types="bun-types" />
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { Elysia } from "elysia";
import db from "@/config/db";
import env from "@/config/env";
import checkAuthentication from "@/middlewares/checkAuthentication";
import errorHandler from "@/middlewares/errorHandler";
import Token from "@/utils/token";
import { AppError } from "@/utils/error";
import { ERROR_CODES } from "@/utils/errorCodes";
import Controller from "./controller";
import userRoutes from "./route";
import Service from "./service";

const now = new Date("2026-01-01T00:00:00.000Z");

const fakeUsers = [
  {
    id: 1,
    email: "alice.tester@example.test",
    name: "Alice",
    avatarUrl: null,
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 2,
    email: "bob.tester@example.test",
    name: "Bob",
    avatarUrl: null,
    createdAt: now,
    updatedAt: now,
  },
];

const mockUserDbSelect = (userForShow?: (typeof fakeUsers)[number]) =>
  spyOn(db, "select").mockImplementation(((fields: Record<string, unknown>) => {
    const isCountQuery = fields && "count" in fields;
    if (isCountQuery) {
      return {
        from: () => ({
          where: async () => [{ count: fakeUsers.length }],
        }),
      } as any;
    }

    return {
      from: () => ({
        where: () => ({
          limit: (limitArg: number) => {
            const singleRow = userForShow ? [userForShow] : [fakeUsers[0]];
            const resultPromise = Promise.resolve(singleRow);
            return Object.assign(resultPromise, {
              offset: async () => fakeUsers.slice(0, limitArg),
            });
          },
        }),
      }),
    } as any;
  }) as any);

const buildUsersApp = () => {
  const app = new Elysia();
  errorHandler(app);

  for (const route of userRoutes) {
    const beforeHooks: Array<(ctx: any) => unknown> = [];

    if (route.authorization) {
      const allowTo = ("authCheckType" in route ? route.authCheckType : []) ?? [];
      beforeHooks.push(async (ctx: any) => {
        await checkAuthentication(ctx, allowTo);
      });
    }

    if (route.validation) {
      const validationHooks = Array.isArray(route.validation)
        ? route.validation
        : [route.validation];
      for (const hook of validationHooks) {
        const fn = (hook as any)?.beforeHandle;
        if (fn) beforeHooks.push(fn);
      }
    }

    const hooks: Record<string, unknown> = {};
    if (beforeHooks.length > 0) {
      hooks.beforeHandle = async (ctx: any) => {
        for (const fn of beforeHooks) {
          const shortCircuit = await fn(ctx);
          if (shortCircuit !== undefined) return shortCircuit;
        }
      };
    }

    const handler = async (context: any) => {
      const req = {
        ...context,
        body: context.body,
        query: context.query,
        params: context.params,
        headers: context.headers,
        path: context.path,
        user: context.user,
      };
      const data = await (route.controller as any)(req);
      return { success: true, data, message: "SUCCESS" };
    };

    (app as any)[route.method](`/api/${route.path}`, handler, hooks);
  }

  return app;
};

const expectAppError = async (
  promise: Promise<unknown>,
  expectedStatus: number,
  expectedCode: string,
) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).status).toBe(expectedStatus);
    expect((error as AppError).code).toBe(expectedCode);
    return;
  }
  throw new Error(`Expected AppError(${expectedStatus}, ${expectedCode})`);
};

describe("users endpoint authorization", () => {
  const originalJwtSecret = env.JWT_SECRET;
  let selectSpy: ReturnType<typeof spyOn> | undefined;

  beforeAll(() => {
    env.JWT_SECRET = originalJwtSecret || "test-jwt-secret-for-user-auth";
  });

  afterEach(() => {
    selectSpy?.mockRestore();
    selectSpy = undefined;
  });

  afterAll(() => {
    env.JWT_SECRET = originalJwtSecret;
  });

  describe("HTTP route enforcement", () => {
    it("returns 403 for a regular user on GET /api/users", async () => {
      selectSpy = mockUserDbSelect();
      const userBToken = await Token.sign(
        { id: 2, email: "bob.tester@example.test", role: "user" },
        "1h",
      );

      const response = await buildUsersApp().handle(
        new Request("http://localhost/api/users?page=1&limit=10", {
          headers: { Authorization: `Bearer ${userBToken}` },
        }),
      );
      const body = (await response.json()) as Record<string, any>;

      expect(response.status).toBe(403);
      expect(body.success).toBe(false);
      expect(body.error).toBe(ERROR_CODES.ROLE_FORBIDDEN);
      expect(selectSpy).not.toHaveBeenCalled();
    });

    it("returns 403 for a regular user on GET /api/users/:id for another user", async () => {
      selectSpy = mockUserDbSelect(fakeUsers[0]);
      const userBToken = await Token.sign(
        { id: 2, email: "bob.tester@example.test", role: "user" },
        "1h",
      );

      const response = await buildUsersApp().handle(
        new Request("http://localhost/api/users/1", {
          headers: { Authorization: `Bearer ${userBToken}` },
        }),
      );
      const body = (await response.json()) as Record<string, any>;

      expect(response.status).toBe(403);
      expect(body.success).toBe(false);
      expect(body.error).toBe(ERROR_CODES.ROLE_FORBIDDEN);
      expect(selectSpy).not.toHaveBeenCalled();
    });

    it("returns 200 for a regular user on GET /api/users/:id for their own account", async () => {
      selectSpy = mockUserDbSelect(fakeUsers[1]);
      const userBToken = await Token.sign(
        { id: 2, email: "bob.tester@example.test", role: "user" },
        "1h",
      );

      const response = await buildUsersApp().handle(
        new Request("http://localhost/api/users/2", {
          headers: { Authorization: `Bearer ${userBToken}` },
        }),
      );
      const body = (await response.json()) as Record<string, any>;

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.data.id).toBe(2);
      expect(body.data.email).toBe("bob.tester@example.test");
    });

    it("keeps GET /api/users/me accessible for a regular user", async () => {
      selectSpy = mockUserDbSelect(fakeUsers[1]);
      const userBToken = await Token.sign(
        { id: 2, email: "bob.tester@example.test", role: "user" },
        "1h",
      );

      const response = await buildUsersApp().handle(
        new Request("http://localhost/api/users/me", {
          headers: { Authorization: `Bearer ${userBToken}` },
        }),
      );
      const body = (await response.json()) as Record<string, any>;

      expect(response.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.data.id).toBe(2);
    });

    it("returns 200 for an admin on GET /api/users and GET /api/users/:id", async () => {
      const adminToken = await Token.sign(
        { id: 99, email: "admin@example.test", role: "admin" },
        "1h",
      );

      selectSpy = mockUserDbSelect();
      const listResponse = await buildUsersApp().handle(
        new Request("http://localhost/api/users?page=1&limit=10", {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
      );
      const listBody = (await listResponse.json()) as Record<string, any>;

      expect(listResponse.status).toBe(200);
      expect(listBody.success).toBe(true);
      expect(listBody.data.total).toBe(2);
      expect(listBody.data.items).toHaveLength(2);

      selectSpy.mockRestore();
      selectSpy = mockUserDbSelect(fakeUsers[0]);
      const showResponse = await buildUsersApp().handle(
        new Request("http://localhost/api/users/1", {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
      );
      const showBody = (await showResponse.json()) as Record<string, any>;

      expect(showResponse.status).toBe(200);
      expect(showBody.success).toBe(true);
      expect(showBody.data.id).toBe(1);
      expect(showBody.data.email).toBe("alice.tester@example.test");
    });

    it("returns 401 when Authorization header is missing", async () => {
      const listResponse = await buildUsersApp().handle(
        new Request("http://localhost/api/users?page=1&limit=10"),
      );
      const showResponse = await buildUsersApp().handle(
        new Request("http://localhost/api/users/1"),
      );

      expect(listResponse.status).toBe(401);
      expect(showResponse.status).toBe(401);
    });
  });

  describe("service and controller defense-in-depth", () => {
    it("rejects non-admin callers in Service.list and Controller.list", async () => {
      selectSpy = mockUserDbSelect();
      const regularUser = { id: 2, role: "user" };

      await expectAppError(
        Service.list(regularUser, { page: 1, limit: 10 }),
        403,
        ERROR_CODES.ROLE_FORBIDDEN,
      );
      await expectAppError(
        Controller.list({ user: regularUser, query: { page: 1, limit: 10 } } as any),
        403,
        ERROR_CODES.ROLE_FORBIDDEN,
      );
      expect(selectSpy).not.toHaveBeenCalled();
    });

    it("rejects cross-user reads in Service.show and Controller.show", async () => {
      selectSpy = mockUserDbSelect(fakeUsers[0]);
      const regularUser = { id: 2, role: "user" };

      await expectAppError(
        Service.show(regularUser, 1),
        403,
        ERROR_CODES.ROLE_FORBIDDEN,
      );
      await expectAppError(
        Controller.show({ user: regularUser, params: { id: "1" } } as any),
        403,
        ERROR_CODES.ROLE_FORBIDDEN,
      );
      expect(selectSpy).not.toHaveBeenCalled();
    });

    it("fails closed with 401 on missing or non-numeric JWT IDs", async () => {
      selectSpy = mockUserDbSelect(fakeUsers[0]);
      const invalidViewers = [
        undefined,
        null,
        { role: "admin" },
        { id: "", role: "admin" },
        { id: "not-a-number", role: "user" },
        { id: 0, role: "admin" },
        { id: -1, role: "user" },
      ];

      for (const viewer of invalidViewers) {
        await expectAppError(
          Service.list(viewer, { page: 1, limit: 10 }),
          401,
          ERROR_CODES.TOKEN_INVALID,
        );
        await expectAppError(
          Service.show(viewer, 1),
          401,
          ERROR_CODES.TOKEN_INVALID,
        );
        await expectAppError(
          Controller.show({ user: viewer, params: { id: "1" } } as any),
          401,
          ERROR_CODES.TOKEN_INVALID,
        );
      }

      expect(selectSpy).not.toHaveBeenCalled();
    });

    it("handles legacy tokens without role claim by denying list/other-user and allowing self", async () => {
      selectSpy = mockUserDbSelect(fakeUsers[1]);
      const legacyViewer = { id: 2 };

      await expectAppError(
        Service.list(legacyViewer, { page: 1, limit: 10 }),
        403,
        ERROR_CODES.ROLE_FORBIDDEN,
      );
      await expectAppError(
        Service.show(legacyViewer, 1),
        403,
        ERROR_CODES.ROLE_FORBIDDEN,
      );

      const selfProfile = await Service.show(legacyViewer, 2);
      expect(selfProfile.id).toBe(2);
    });
  });
});
