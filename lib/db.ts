import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { Pool } from "pg";

type HyperdriveBinding = {
  connectionString: string;
};

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
  pgPool: Pool | undefined;
  pgPoolConnectionString: string | undefined;
};

/**
 * Resolve the database connection string for the current runtime.
 *
 * - On Cloudflare Workers (OpenNext) the Worker talks to Supabase through the
 *   HYPERDRIVE binding. Hyperdrive handles the upstream connection pooling, so
 *   we only need its connection string.
 * - Everywhere else (`next dev`, `prisma` CLI, seed scripts, CI builds) fall
 *   back to the local DATABASE_URL.
 */
const resolveConnectionString = (): string => {
  try {
    const { env } = getCloudflareContext();
    const hyperdrive = (
      env as typeof env & { HYPERDRIVE?: HyperdriveBinding }
    ).HYPERDRIVE;

    if (hyperdrive?.connectionString) {
      return hyperdrive.connectionString;
    }
  } catch {
    // getCloudflareContext() throws when there is no Cloudflare request
    // context (e.g. `next dev` without initOpenNextCloudflareForDev, or when
    // running Prisma scripts directly). Falling through to DATABASE_URL is
    // exactly what we want in those cases.
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      "No database connection string available: bind HYPERDRIVE (Cloudflare Workers) or set DATABASE_URL (local development)",
    );
  }

  return connectionString;
};

/**
 * Create the pg pool.
 *
 * `PrismaPg` does not cache prepared statements unless `statementNameGenerator`
 * is supplied, so queries use unnamed statements and stay compatible with
 * PgBouncer-style transaction pooling (Supabase pooler / Hyperdrive).
 *
 * The pool is intentionally small: Hyperdrive already keeps a pool of upstream
 * connections, and each Worker isolate only handles a few concurrent queries.
 */
const createPool = (connectionString: string): Pool => {
  const pool = new Pool({
    connectionString,
    max: 5,
    idleTimeoutMillis: 5000,
    connectionTimeoutMillis: 10000,
    maxUses: 7500,
    allowExitOnIdle: true,
  });

  pool.on("error", (error) => {
    console.error("[db] Unexpected idle PostgreSQL client error", error);
  });

  return pool;
};

const createPrismaClient = (connectionString: string): PrismaClient => {
  let pool = globalForPrisma.pgPool;

  // Reuse the pool across hot reloads and warm Worker isolates. Only rebuild it
  // if the connection target actually changed (e.g. reconnecting after a
  // Hyperdrive/credentials update) so we don't leak sockets.
  if (!pool || globalForPrisma.pgPoolConnectionString !== connectionString) {
    pool = createPool(connectionString);
    globalForPrisma.pgPool = pool;
    globalForPrisma.pgPoolConnectionString = connectionString;
  }

  // Type cast required due to @prisma/adapter-pg having a different @types/pg
  // version than the project's pg package.
  const adapter = new PrismaPg(
    pool as unknown as ConstructorParameters<typeof PrismaPg>[0],
  );

  return new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === "development" ? ["query", "error", "warn"] : ["error"],
  });
};

/**
 * Lazily create the Prisma client on first use.
 *
 * Initialisation must happen inside a request: on Workers the Hyperdrive
 * binding is only available from the Cloudflare context, which does not exist
 * while the Worker module is being evaluated at startup. The Proxy keeps the
 * existing `db.model.method()` call sites unchanged while deferring creation.
 */
const getPrismaClient = (): PrismaClient => {
  if (!globalForPrisma.prisma) {
    globalForPrisma.prisma = createPrismaClient(resolveConnectionString());
  }

  return globalForPrisma.prisma;
};

export const db: PrismaClient = new Proxy({} as PrismaClient, {
  get(_target, property) {
    const client = getPrismaClient();
    const value = Reflect.get(client, property) as unknown;

    return typeof value === "function" ? value.bind(client) : value;
  },
});
