import { env } from "cloudflare:workers";
import type { Jwk } from "better-auth/plugins";

/**
 * Where this Worker keeps its token-signing keys (see migrations/0002_worker_jwks.sql).
 *
 * The sign-in database is shared by several steps, each with its own BETTER_AUTH_SECRET, and
 * Better Auth seals each private key with that secret. So each Worker reads and writes only
 * its own rows, keyed by its host; the keys stay sealed with this Worker's secret.
 */
interface Row {
  id: string;
  publicKey: string;
  privateKey: string;
  createdAt: string;
  expiresAt: string | null;
  alg: string | null;
  crv: string | null;
}

export function workerJwksStore(worker: string) {
  return {
    async getJwks(): Promise<Jwk[]> {
      const { results } = await env.DB.prepare(
        `SELECT id, publicKey, privateKey, createdAt, expiresAt, alg, crv FROM worker_jwks WHERE worker = ? ORDER BY createdAt`,
      )
        .bind(worker)
        .all<Row>();
      return results.map((r) => ({
        id: r.id,
        publicKey: r.publicKey,
        privateKey: r.privateKey,
        createdAt: new Date(r.createdAt),
        ...(r.expiresAt ? { expiresAt: new Date(r.expiresAt) } : {}),
        ...(r.alg ? { alg: r.alg as Jwk["alg"] } : {}),
        ...(r.crv ? { crv: r.crv as Jwk["crv"] } : {}),
      }));
    },
    async createJwk(data: Omit<Jwk, "id">): Promise<Jwk> {
      const jwk: Jwk = { ...data, id: crypto.randomUUID() };
      await env.DB.prepare(
        `INSERT INTO worker_jwks (worker, id, publicKey, privateKey, createdAt, expiresAt, alg, crv) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(worker, jwk.id, jwk.publicKey, jwk.privateKey, jwk.createdAt.toISOString(), jwk.expiresAt?.toISOString() ?? null, jwk.alg ?? null, jwk.crv ?? null)
        .run();
      return jwk;
    },
  };
}
