import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { Client } from "pg";
import { db } from "@/lib/db";

// Temporary diagnostic endpoint: reports whether the Worker can reach the
// database through Hyperdrive and, if not, whether a direct connection using
// DATABASE_URL works.
export const dynamic = "force-dynamic";

type DriverError = { ok: false; ms: number; name?: string; message?: string; code?: string };

const describeError = (error: unknown, ms: number): DriverError => {
  const err = error as { name?: string; message?: string; code?: string };
  return { ok: false, ms, name: err?.name, message: err?.message, code: err?.code };
};

export async function GET() {
  let hasDatabaseUrl = false;

  try {
    const { env } = getCloudflareContext();
    hasDatabaseUrl = typeof (env as { DATABASE_URL?: string }).DATABASE_URL === "string";
  } catch {
    // no Cloudflare context
  }

  hasDatabaseUrl ||= typeof process.env.DATABASE_URL === "string";

  const hyperdriveStartedAt = Date.now();
  let hyperdrive: { ok: true; ms: number; rows: unknown } | DriverError;

  try {
    const rows = await db.$queryRawUnsafe<Array<{ ok: number }>>("SELECT 1 AS ok");
    hyperdrive = { ok: true, ms: Date.now() - hyperdriveStartedAt, rows };
  } catch (error) {
    hyperdrive = describeError(error, Date.now() - hyperdriveStartedAt);
  }

  let direct: { ok: true; ms: number; rows: unknown } | DriverError | { skipped: string } = {
    skipped: "DATABASE_URL is not available",
  };

  if (!hyperdrive.ok && hasDatabaseUrl && process.env.DATABASE_URL) {
    const startedAt = Date.now();
    const client = new Client({
      connectionString: process.env.DATABASE_URL,
      connectionTimeoutMillis: 8000,
    });

    try {
      await client.connect();
      const result = await client.query("SELECT 1 AS ok");
      direct = { ok: true, ms: Date.now() - startedAt, rows: result.rows };
    } catch (error) {
      direct = describeError(error, Date.now() - startedAt);
    } finally {
      await client.end().catch(() => {});
    }
  }

  return NextResponse.json(
    { hasDatabaseUrl, hyperdrive, direct },
    { status: hyperdrive.ok ? 200 : 500 },
  );
}
