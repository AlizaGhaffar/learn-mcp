-- Steps 14 to 21 share ONE sign-in database (free plan: 10 D1 databases).
-- Better Auth seals each token-signing private key with the Worker's own BETTER_AUTH_SECRET,
-- and every step has its own secret, so one shared "jwks" table can't serve them all:
-- a step can't open another step's key. From step 15 each Worker keeps its OWN keys here,
-- keyed by its host. Step 14 keeps using "jwks" and is not affected.
create table if not exists "worker_jwks" (
  "worker" text not null,
  "id" text not null primary key,
  "publicKey" text not null,
  "privateKey" text not null,
  "createdAt" text not null,
  "expiresAt" text,
  "alg" text,
  "crv" text
);
create index if not exists "worker_jwks_worker" on "worker_jwks" ("worker");
