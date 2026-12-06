import pg from "pg";
import type { Sql } from "./sales";

/**
 * One Postgres connection per request, opened only if a tool needs it and
 * closed when the request ends. A Worker must not keep a connection in module
 * scope between requests (book lesson 17.4); step 06 puts Hyperdrive in front
 * of Neon so these short connections are pooled and fast.
 */
export function connectionForRequest(databaseUrl: string) {
  let client: pg.Client | undefined;
  let ready: Promise<Sql> | undefined;
  return {
    get(): Promise<Sql> {
      ready ??= (async () => {
        client = new pg.Client({ connectionString: databaseUrl });
        await client.connect();
        return client as unknown as Sql;
      })();
      return ready;
    },
    async close(): Promise<void> {
      if (client) await client.end().catch(() => {});
    },
  };
}
