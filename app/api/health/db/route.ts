import { NextResponse } from "next/server";
import { db } from "@/lib/db";

// Temporary diagnostic endpoint: reports whether the Worker can reach the
// database through Hyperdrive and, if not, the driver error.
export const dynamic = "force-dynamic";

export async function GET() {
  const startedAt = Date.now();

  try {
    const rows = await db.$queryRawUnsafe<Array<{ ok: number }>>("SELECT 1 AS ok");

    return NextResponse.json({
      ok: true,
      ms: Date.now() - startedAt,
      rows,
    });
  } catch (error) {
    const err = error as { name?: string; message?: string; code?: string };

    return NextResponse.json(
      {
        ok: false,
        ms: Date.now() - startedAt,
        name: err?.name,
        message: err?.message,
        code: err?.code,
      },
      { status: 500 },
    );
  }
}
