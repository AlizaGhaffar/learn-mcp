import { env } from "cloudflare:workers";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { safeFetchClientMetadata } from "./cimd-fetch";
import { workerJwksStore } from "./jwks-store";

/**
 * Better Auth is BOTH halves of OAuth here:
 * - the authorization server Claude / ChatGPT send the user to (sign-in,
 *   consent, /oauth2/token), storing users, sessions, companies and OAuth
 *   clients in D1;
 * - the issuer of the JWT access tokens that /mcp verifies on every request.
 *
 * Users, roles and companies live in D1. Notes stay in KV (step 02/03).
 */

/** Public origin of this Worker, e.g. https://learn-mcp-step-15.<sub>.workers.dev */
export const BASE_URL = env.BASE_URL.replace(/\/$/, "");
/** The MCP endpoint. Tokens are audience-bound to exactly this URL (RFC 8707). */
export const MCP_RESOURCE = `${BASE_URL}/mcp`;

/** Claim we add to every access token: the company the user picked when connecting. */
export const ORG_CLAIM = "org_id";

export const auth = betterAuth({
  baseURL: BASE_URL,
  basePath: "/api/auth",
  secret: env.BETTER_AUTH_SECRET,
  // Better Auth recognises a D1 binding and uses its built-in D1 dialect.
  database: env.DB,
  trustedOrigins: [BASE_URL],

  emailAndPassword: {
    enabled: true,
    minPasswordLength: 12,
    maxPasswordLength: 128,
    // Sign the user straight in after sign-up so the OAuth flow can continue.
    autoSignIn: true,
  },

  // The JWT plugin signs access tokens. Its own /token route is disabled:
  // OAuth clients get tokens only from /oauth2/token.
  disabledPaths: ["/token"],

  plugins: [
    // Keys in this Worker's OWN rows of the shared sign-in database (see src/jwks-store.ts).
    jwt({ disableSettingJwtHeader: true, adapter: workerJwksStore(new URL(BASE_URL).host) }),

    // Every user belongs to a company (organization) with a role.
    // The creator of a company is its admin; invited people are members.
    organization({ creatorRole: "admin" }),

    mcp({
      resource: MCP_RESOURCE,
      loginPage: "/sign-in",
      consentPage: "/consent",

      // After sign-in, the user picks which company this connection acts for.
      // The choice is stored with the consent and copied into the token.
      postLogin: {
        page: "/select-company",
        shouldRedirect: async ({ session, user, isContinuation }) => {
          const companies = await countMemberships(user.id);
          if (companies <= 1) return false; // nothing to choose
          // Coming back from the picker: accept only an active company the user belongs to.
          if (isContinuation) {
            const orgId = session.activeOrganizationId as string | null | undefined;
            return !(orgId && (await roleIn(orgId, user.id)));
          }
          return true;
        },
        consentReferenceId: async ({ session, user }) => {
          const orgId = session.activeOrganizationId as string | null | undefined;
          // Fail closed: no company, or not a member of it → no token.
          if (!orgId || !(await roleIn(orgId, user.id))) {
            throw new Error("No active company for this sign-in");
          }
          return orgId;
        },
      },
      customAccessTokenClaims: ({ referenceId }) => (referenceId ? { [ORG_CLAIM]: referenceId } : {}),

      // Client registration. CIMD (below) is preferred by the 2026-07-28 spec.
      // DCR stays on as the fallback the spec still allows, for clients that
      // haven't moved to CIMD. A registered client still needs a real user to
      // sign in and consent before it gets any token.
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      // Better Auth is built once per isolate, but Workers can run many isolates.
      resourceSeedScope: "process",
    }),

    cimd({
      fetchClientMetadataResource: safeFetchClientMetadata,
      metadataProfile: "mcp-2026-07-28",
    }),
  ],

  databaseHooks: {
    session: {
      create: {
        // Every session starts in one of the user's companies. On a first
        // sign-in the user has none yet, so their personal company is created
        // here, with them as its admin. (A user "create.after" hook would be
        // too late: Better Auth runs those only after sign-up finishes, but the
        // OAuth flow needs the company during sign-up.)
        before: async (session) => {
          const orgId = (await firstCompany(session.userId)) ?? (await createPersonalCompany(session.userId));
          return { data: { ...session, activeOrganizationId: orgId } };
        },
      },
    },
  },
});

async function firstCompany(userId: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt LIMIT 1")
    .bind(userId)
    .first<{ organizationId: string }>();
  return row?.organizationId ?? null;
}

async function createPersonalCompany(userId: string): Promise<string> {
  const user = await env.DB.prepare("SELECT name, email FROM user WHERE id = ?")
    .bind(userId)
    .first<{ name: string; email: string }>();
  const label = user?.name || user?.email.split("@")[0] || "My";
  const org = await auth.api.createOrganization({
    body: { name: `${label}'s company`, slug: `personal-${userId.toLowerCase()}`, userId },
  });
  if (!org) throw new Error("Could not create the personal company");
  return org.id;
}

/** The user's CURRENT role in a company, read from D1 (null if not a member). */
export async function roleIn(orgId: string, userId: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT role FROM member WHERE organizationId = ? AND userId = ?")
    .bind(orgId, userId)
    .first<{ role: string }>();
  return row?.role ?? null;
}

async function countMemberships(userId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM member WHERE userId = ?")
    .bind(userId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}
