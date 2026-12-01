// npm run db:setup-connector -- [hyperdrive-name]
//
// Gives the connector role (stockroom_app, created by migration 0006) a fresh
// random password on the database in DATABASE_URL (the OWNER's connection
// string, pasted into this terminal only), and, if a name is given, creates a
// Hyperdrive config that logs in as that role with query caching OFF.
//
// The password is generated here, used, and never printed or saved to a file:
// it exists only in Neon and inside the Hyperdrive config.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import pg from "pg";

const ownerUrl = process.env.DATABASE_URL?.trim();
if (!ownerUrl) {
  console.error("Paste the OWNER connection string first (DATABASE_URL is empty). Nothing was changed.");
  process.exit(1);
}
const hyperdriveName = process.argv[2];
const owner = new URL(ownerUrl);
console.log(`Database: ${owner.hostname}`);

// base64url: letters, digits, - and _ only, so it is safe inside the SQL literal below.
const password = randomBytes(32).toString("base64url");

const client = new pg.Client({ connectionString: ownerUrl });
await client.connect();
try {
  const role = await client.query("SELECT rolbypassrls FROM pg_roles WHERE rolname = 'stockroom_app'");
  if (role.rows.length !== 1) throw new Error("Role stockroom_app not found: run npm run db:migrate on this branch first.");
  if (role.rows[0].rolbypassrls) throw new Error("stockroom_app has BYPASSRLS — refusing to use it.");
  // ALTER ROLE can't take a $1 parameter for the password; the value is base64url, so quoting is safe.
  await client.query(`ALTER ROLE stockroom_app WITH PASSWORD '${password}'`);
  console.log("Password set for stockroom_app (not shown).");
} finally {
  await client.end();
}

if (!hyperdriveName) process.exit(0);

const connector = new URL(ownerUrl);
connector.username = "stockroom_app";
connector.password = password;
connector.port = connector.port || "5432";
connector.search = "?sslmode=require";

const result = spawnSync(
  "npx",
  ["wrangler", "hyperdrive", "create", hyperdriveName, `--connection-string=${connector.toString()}`, "--caching-disabled"],
  { encoding: "utf8", shell: true },
);
// Show Wrangler's answer, but never the connection string it was given.
const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.replaceAll(password, "********");
const id = output.match(/"id":\s*"([0-9a-f]{32})"/)?.[1];
if (id) {
  console.log(`Hyperdrive "${hyperdriveName}" created, caching OFF. Its id (not a secret): ${id}`);
} else {
  console.error("Hyperdrive was not created. Wrangler said:\n" + output.split("\n").filter((l) => l.trim()).slice(-8).join("\n"));
  process.exit(1);
}
