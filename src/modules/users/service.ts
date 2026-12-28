import { and, eq, ilike, sql } from "drizzle-orm";
import db from "@/config/db";
import schema from "./schema";
import { publicUserSelect, userAuthSelect } from "./repository";
import Resource from "./resource";
import { hashPassword, comparePassword } from "@/utils/hashPassword";
import Token from "@/utils/token";
import { verifyGoogleIdToken } from "./googleOAuth";
import type { VerifiedOAuthProfile } from "./oauthTypes";
import {
  throwConflictError,
  throwErrorOnValidation,
  throwForbiddenError,
  throwNotFoundError,
  throwUnauthorizedError,
} from "@/utils/error";
import { ERROR_CODES } from "@/utils/errorCodes";

type PaginationQuery = { page?: number; limit?: number; search?: string };
export type Viewer = { id?: number | string; role?: string } | undefined | null;

const requireAuthenticatedViewer = (viewer: Viewer): { id: number; role?: string } => {
  const viewerId = Number(viewer?.id);
  if (!viewer || !Number.isInteger(viewerId) || viewerId <= 0) {
    throw throwUnauthorizedError("Login required");
  }
  return { id: viewerId, role: viewer.role };
};

const requireAdmin = (viewer: Viewer) => {
  const { role } = requireAuthenticatedViewer(viewer);
  if (role !== "admin") {
    throw throwForbiddenError("Admin access required");
  }
};

const requireAdminOrSelf = (viewer: Viewer, targetUserId: number) => {
  const { id: viewerId, role } = requireAuthenticatedViewer(viewer);
  if (role === "admin") return;
  if (viewerId !== Number(targetUserId)) {
    throw throwForbiddenError("You can only access your own user profile");
  }
};

type PublicUser = {
  id: number;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type AuthUser = PublicUser & {
  passwordHash: string | null;
  emailVerified: boolean;
  tokenVersion: number;
};

type DbExecutor = Pick<typeof db, "select" | "insert" | "update">;

const normalizeEmail = (email: string): string => email.trim().toLowerCase();

const tokenFor = (user: { id: number; email: string; tokenVersion: number }) =>
  Token.sign(
    { id: user.id, email: user.email, role: "user", tokenVersion: user.tokenVersion },
    "7d",
  );

/**
 * Staged-auth lookup. `hasPassword` is false for Google-only accounts, so the
 * client can hide the password field and point at the Google button instead.
 * No profile fields leave this endpoint — only whether the email is known.
 */
export type EmailLookupResult = { exists: boolean; hasPassword: boolean };

const emailLookup = async (input: { email: string }): Promise<EmailLookupResult> => {
  const email = normalizeEmail(input.email);
  const [row] = await db
    .select({ passwordHash: schema.usersSchema.passwordHash })
    .from(schema.usersSchema)
    .where(eq(schema.usersSchema.email, email))
    .limit(1);

  return {
    exists: row !== undefined,
    hasPassword: Boolean(row?.passwordHash),
  };
};

const signup = async (input: { email: string; password: string }) => {
  const email = normalizeEmail(input.email);
  const existing = await db
    .select({ id: schema.usersSchema.id })
    .from(schema.usersSchema)
    .where(eq(schema.usersSchema.email, email))
    .limit(1);
  if (existing.length > 0) {
    throw throwConflictError(
      "An account with this email already exists",
      ERROR_CODES.AUTH_EMAIL_TAKEN,
    );
  }

  const passwordHash = await hashPassword(input.password);
  const created =
    (
      await db.insert(schema.usersSchema).values({ email, passwordHash }).returning(userAuthSelect)
    )[0] ?? throwErrorOnValidation("Failed to create user");
  const token = await tokenFor(created);
  return { user: Resource.toUserJson(created), token };
};

const login = async (input: { email: string; password: string }) => {
  const email = normalizeEmail(input.email);
  const row =
    (
      await db
        .select(userAuthSelect)
        .from(schema.usersSchema)
        .where(eq(schema.usersSchema.email, email))
        .limit(1)
    )[0] ??
    throwUnauthorizedError("Invalid email or password", ERROR_CODES.AUTH_INVALID_CREDENTIALS);
  // OAuth-only accounts have no password. Never call bcrypt with null.
  if (!row.passwordHash) {
    throw throwUnauthorizedError(
      "This account uses Google sign-in",
      ERROR_CODES.AUTH_ACCOUNT_USES_GOOGLE,
    );
  }
  const ok = await comparePassword(input.password, row.passwordHash);
  if (!ok) {
    throw throwUnauthorizedError("Invalid email or password", ERROR_CODES.AUTH_INVALID_CREDENTIALS);
  }
  const token = await tokenFor(row);
  return { user: Resource.toUserJson(row), token };
};

const me = async (userId: number) => {
  const [row] = await db
    .select(publicUserSelect)
    .from(schema.usersSchema)
    .where(eq(schema.usersSchema.id, userId))
    .limit(1);
  if (!row) throw throwNotFoundError("User");
  return Resource.toUserJson(row);
};

// Single-user read: admins can inspect any user; regular users can only read themselves.
const show = async (viewer: Viewer, userId: number) => {
  requireAdminOrSelf(viewer, userId);
  return me(userId);
};

// Admin-only user list. Route gate is `authCheckType: ["admin"]`; this check
// provides defense-in-depth so a route misconfiguration cannot leak user data.
const list = async (viewer: Viewer, query: PaginationQuery) => {
  requireAdmin(viewer);
  const page = Number(query?.page) || 1;
  const limit = Math.min(Number(query?.limit) || 10, 100);
  const offset = (page - 1) * limit;

  const where = query?.search
    ? ilike(schema.usersSchema.email, `%${query.search.trim()}%`)
    : undefined;
  const items = await db
    .select(publicUserSelect)
    .from(schema.usersSchema)
    .where(where)
    .limit(limit)
    .offset(offset);
  const countRows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.usersSchema)
    .where(where);
  const count = countRows[0]?.count ?? 0;
  return { items: Resource.userCollection(items), page, limit, total: count };
};

const refreshOAuthProfile = async (
  user: AuthUser,
  profile: VerifiedOAuthProfile,
  executor: DbExecutor = db,
): Promise<AuthUser> => {
  const patch: Partial<Pick<PublicUser, "name" | "avatarUrl" | "updatedAt">> = {};
  if (profile.name && profile.name !== user.name) patch.name = profile.name;
  if (profile.avatarUrl && profile.avatarUrl !== user.avatarUrl) patch.avatarUrl = profile.avatarUrl;
  if (Object.keys(patch).length === 0) return user;

  patch.updatedAt = new Date();
  const [updated] = await executor
    .update(schema.usersSchema)
    .set(patch)
    .where(eq(schema.usersSchema.id, user.id))
    .returning(userAuthSelect);
  return updated ?? user;
};

const findByOAuthLink = async (profile: VerifiedOAuthProfile, executor: DbExecutor = db) => {
  const [link] = await executor
    .select()
    .from(schema.oauthAccountsSchema)
    .where(
      and(
        eq(schema.oauthAccountsSchema.provider, profile.provider),
        eq(schema.oauthAccountsSchema.providerAccountId, profile.providerAccountId),
      ),
    )
    .limit(1);
  return link;
};

const findOrCreateOAuthUser = async (profile: VerifiedOAuthProfile) => {
  const existingLink = await findByOAuthLink(profile);
  if (existingLink) {
    const [linkedUser] = await db
      .select(userAuthSelect)
      .from(schema.usersSchema)
      .where(eq(schema.usersSchema.id, existingLink.userId))
      .limit(1);
    if (!linkedUser) {
      throw throwUnauthorizedError(
        "Linked account no longer exists",
        ERROR_CODES.AUTH_LINKED_USER_MISSING,
      );
    }
    const user = await refreshOAuthProfile(linkedUser, profile);
    return { user: Resource.toUserJson(user), token: await tokenFor(user), isNewUser: false };
  }

  const { user, isNewUser } = await db.transaction(async (tx) => {
    let isNew = false;
    let currentUser: AuthUser | undefined;

    // Link by email only when the provider verified it. This is what lets a
    // password user press "Continue with Google" without a duplicate account.
    if (profile.email && profile.emailVerified) {
      const email = normalizeEmail(profile.email);
      [currentUser] = await tx
        .select(userAuthSelect)
        .from(schema.usersSchema)
        .where(eq(schema.usersSchema.email, email))
        .limit(1);

      if (currentUser) {
        const [otherProviderLink] = await tx
          .select()
          .from(schema.oauthAccountsSchema)
          .where(
            and(
              eq(schema.oauthAccountsSchema.userId, currentUser.id),
              eq(schema.oauthAccountsSchema.provider, profile.provider),
            ),
          )
          .limit(1);
        if (
          otherProviderLink &&
          otherProviderLink.providerAccountId !== profile.providerAccountId
        ) {
          throw throwUnauthorizedError(
            "This account is already linked to a different Google account",
            ERROR_CODES.AUTH_GOOGLE_LINKED_TO_OTHER,
          );
        }

        if (!currentUser.emailVerified) {
          // Unverified password account claimed by verified Google identity:
          // clear passwordHash and rotate tokenVersion so pre-registered
          // credentials and pre-existing signup JWTs are immediately invalidated.
          const patch: {
            passwordHash: null;
            emailVerified: boolean;
            tokenVersion: ReturnType<typeof sql<number>>;
            name?: string;
            avatarUrl?: string;
            updatedAt: Date;
          } = {
            passwordHash: null,
            emailVerified: true,
            tokenVersion: sql<number>`${schema.usersSchema.tokenVersion} + 1`,
            updatedAt: new Date(),
          };
          if (profile.name && profile.name !== currentUser.name) patch.name = profile.name;
          if (profile.avatarUrl && profile.avatarUrl !== currentUser.avatarUrl) {
            patch.avatarUrl = profile.avatarUrl;
          }
          const [updated] = await tx
            .update(schema.usersSchema)
            .set(patch)
            .where(eq(schema.usersSchema.id, currentUser.id))
            .returning(userAuthSelect);
          if (updated) currentUser = updated;
        } else {
          // Verified password account: preserve passwordHash and tokenVersion,
          // only adopting Google profile metadata if changed.
          currentUser = await refreshOAuthProfile(currentUser, profile, tx);
        }
      }
    }

    if (!currentUser) {
      if (!profile.email) {
        throw throwUnauthorizedError(
          "Google account has no email",
          ERROR_CODES.AUTH_GOOGLE_EMAIL_MISSING,
        );
      }
      const email = normalizeEmail(profile.email);
      const created = (
        await tx
          .insert(schema.usersSchema)
          .values({
            email,
            passwordHash: null,
            emailVerified: Boolean(profile.emailVerified),
            name: profile.name ?? null,
            avatarUrl: profile.avatarUrl ?? null,
          })
          .returning(userAuthSelect)
      )[0];
      if (!created) throw throwErrorOnValidation("Failed to create user");
      currentUser = created;
      isNew = true;
    }

    const inserted = await tx
      .insert(schema.oauthAccountsSchema)
      .values({
        userId: currentUser.id,
        provider: profile.provider,
        providerAccountId: profile.providerAccountId,
        email: profile.email ? normalizeEmail(profile.email) : null,
      })
      .onConflictDoNothing()
      .returning({ userId: schema.oauthAccountsSchema.userId });

    // Lost a concurrent first-login race: the winning request's link is truth.
    if (inserted.length === 0) {
      const winner = await findByOAuthLink(profile, tx);
      if (winner && winner.userId !== currentUser.id) {
        const [winnerUser] = await tx
          .select(userAuthSelect)
          .from(schema.usersSchema)
          .where(eq(schema.usersSchema.id, winner.userId))
          .limit(1);
        if (!winnerUser) {
          throw throwUnauthorizedError(
            "Linked account no longer exists",
            ERROR_CODES.AUTH_LINKED_USER_MISSING,
          );
        }
        currentUser = winnerUser;
        isNew = false;
      }
    }

    return { user: currentUser, isNewUser: isNew };
  });

  return { user: Resource.toUserJson(user), token: await tokenFor(user), isNewUser };
};

const oauthGoogle = async (idToken: string) => {
  const profile = await verifyGoogleIdToken(idToken);
  return findOrCreateOAuthUser(profile);
};

export default {
  signup,
  login,
  emailLookup,
  me,
  show,
  list,
  oauthGoogle,
  findOrCreateOAuthUser,
};
