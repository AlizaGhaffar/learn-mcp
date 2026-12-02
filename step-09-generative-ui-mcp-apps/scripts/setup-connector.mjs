// npm run db:setup-connector -- <hyperdrive-name>=<database> [<hyperdrive-name>=<database> …]
//
// Gives the connector role (stockroom_app, created by migration 0006) ONE fresh
// random password on this Neon branch (roles are per branch, shared by all its
// databases), then creates one Hyperdrive config per tenant database, each
// logging in as that role, with query caching OFF.
//
// DATABASE_URL = the OWNER's connection string, pasted into this terminal only.
// The password is generated here, used, and never printed or saved to a file.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import pg from "pg";

const ownerUrl = process.env.DATABASE_URL?.trim();
if (!ownerUrl) {
  console.error("Paste the OWNER connection string first (DATABASE_URL is empty). Nothing was changed.");
  process.exit(1);
}
const targets = process.argv.slice(2).map((a) => {
  const [name, database] = a.split("=");
  if (!name || !database || !/^[a-z0-9-]+$/.test(name) || !/^[a-z0-9_]+$/.test(database)) {
    console.error(`Bad argument "${a}". Use <hyperdrive-name>=<database>, e.g. learn-mcp-step-07=neondb`);
    process.exit(1);
  }
  return { name, database };
});
console.log(`Branch host: ${new URL(ownerUrl).hostname}`);

// base64url: letters, digits, - and _ only, so it is safe inside the SQL literal below.
const password = randomBytes(32).toString("base64url");

const client = new pg.Client({ connectionString: ownerUrl });
await client.connect();
try {
  const role = await client.query("SELECT rolbypassrls FROM pg_roles WHERE rolname = 'stockroom_app'");
  if (role.rows.length !== 1) throw new Error("Role stockroom_app not found: run the migrations on this branch first.");
  if (role.rows[0].rolbypassrls) throw new Error("stockroom_app has BYPASSRLS — refusing to use it.");
  // ALTER ROLE can't take a $1 parameter for the password; the value is base64url, so quoting is safe.
  await client.query(`ALTER ROLE stockroom_app WITH PASSWORD '${password}'`);
  console.log("Password set for stockroom_app (not shown).");
} finally {
  await client.end();
}

// Safe to run again: a config that already exists is UPDATED with the new
// password (otherwise a re-run would set a new password and leave the earlier
// Hyperdrive config with the old one, broken).
const list = spawnSync("npx", ["wrangler", "hyperdrive", "list"], { encoding: "utf8", shell: true });
const existing = new Map();
for (const line of `${list.stdout ?? ""}`.split("\n")) {
  const cells = line.split("│").map((c) => c.trim());
  if (/^[0-9a-f]{32}$/.test(cells[1] ?? "")) existing.set(cells[2], cells[1]);
}

for (const { name, database } of targets) {
  const connector = new URL(ownerUrl);
  connector.username = "stockroom_app";
  connector.password = password;
  connector.port = connector.port || "5432";
  connector.pathname = `/${database}`;
  connector.search = "?sslmode=require";
  const existingId = existing.get(name);
  const args = existingId
    ? ["wrangler", "hyperdrive", "update", existingId, `--connection-string=${connector.toString()}`, "--caching-disabled"]
    : ["wrangler", "hyperdrive", "create", name, `--connection-string=${connector.toString()}`, "--caching-disabled"];
  console.log(`${existingId ? "Updating" : "Creating"} Hyperdrive "${name}"…`);
  const result = spawnSync("npx", args, { encoding: "utf8", shell: true });
  // Show Wrangler's answer, but never the connection string it was given.
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.replaceAll(password, "********");
  const id = output.match(/"id":\s*"([0-9a-f]{32})"/)?.[1];
  if (id) {
    console.log(`Hyperdrive "${name}" → database ${database}, caching OFF. Its id (not a secret): ${id}`);
  } else {
    console.error(`Hyperdrive "${name}" was not created. Wrangler said:\n` + output.split("\n").filter((l) => l.trim()).slice(-8).join("\n"));
    process.exit(1);
  }
}
