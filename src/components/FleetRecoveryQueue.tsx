"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { jsonHeadersWithBearer } from "@/lib/client-bearer";
import { recoveryGapHref } from "@/lib/recovery-gap-links";
import type { RecoveryReview, RecoveryRow } from "@/lib/recovery-triage";

type Review = RecoveryReview & { current: boolean; reviewedAt: string };
type Queue = {
  org: { id: string; name: string; country: string; currency: string };
  rows: RecoveryRow[];
  review: Review | null;
};

export function FleetRecoveryQueue({ organizationId }: { organizationId: string }) {
  const [data, setData] = useState<Queue | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch(`/api/triage/recovery?org=${encodeURIComponent(organizationId)}`, {
          signal: controller.signal, headers: await jsonHeadersWithBearer(), cache: "no-store",
        });
        const queue = await res.json();
        if (!res.ok) throw new Error(queue.error || "Request failed");
        if (!controller.signal.aborted) setData(queue);
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "Unable to load recovery queue");
      }
    })();
    return () => controller.abort();
  }, [organizationId, reload]);

  if (error) return <p className="rounded border p-4 text-sm text-red-700">Recovery queue unavailable: {error}.{" "}
    <button className="underline" onClick={() => { setError(""); setReload((n) => n + 1); }}>Retry</button>
  </p>;
  if (!data || data.org.id !== organizationId) return <p className="text-sm text-zinc-500">Loading recovery queue…</p>;

  const money = (n: number) => `${data.org.currency} ${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
  const byId = new Map(data.rows.map((row) => [row.id, row]));
  const priced = data.rows.filter((row) => row.estimate !== null);
  const unpriced = data.rows.filter((row) => row.estimate === null);
  const review = data.review;
  return (
    <section className="space-y-4">
      <h3 className="text-lg font-semibold">{data.org.name} · return to service</h3>
      <p className="text-sm text-zinc-600">
        Lowest documented repair cost first. Amounts are indicative, not a cash-due balance, and exclude any unrecorded labor, transport or testing.
        Incomplete or mixed-currency estimates are not ranked. Open work orders are potential blockers, not a release decision.
      </p>
      <div className="rounded border bg-blue-50/60 p-4 text-sm space-y-2">
        <div className="font-semibold">SITREP review</div>
        {!review ? <p>No SITREP review recorded yet.</p> : (
          <>
            <p>{review.sitrepReference} · {new Date(review.reviewedAt).toLocaleString()}</p>
            {!review.current ? <p>The work orders or cost evidence changed. Showing the live cost ranking until the next review.</p>
              : review.adjustments.length ? (
                <>
                  <p>Recommended to move to the front of the work queue, in order. The cost ranking below is unchanged.</p>
                  <ol className="list-decimal pl-5 space-y-1">
                    {review.adjustments.map(({ vehicleId, reason }) => (
                      <li key={vehicleId}><Link className="font-semibold underline" href={`/vehicles/${encodeURIComponent(vehicleId)}`}>
                        {byId.get(vehicleId)?.code || "Vehicle"}
                      </Link>: {reason}</li>
                    ))}
                  </ol>
                </>
              ) : <p>Reviewed. No change to the cost order recommended.</p>}
          </>
        )}
      </div>
      {data.rows.length === 0 ? <p className="text-sm text-zinc-500">No down vehicles recorded for this country.</p> : (
        <>
          <div className="space-y-2">
            <h4 className="font-medium">Documented cost ranking ({priced.length})</h4>
            {priced.length === 0 && <p className="text-sm text-zinc-500">No comparable estimates on file.</p>}
            {priced.map((row, i) => <RecoveryCard key={row.id} row={row} rank={i + 1} money={money} />)}
          </div>
          {unpriced.length > 0 && <div className="space-y-2">
            <h4 className="font-medium">Needs costing or diagnosis ({unpriced.length})</h4>
            {unpriced.map((row) => <RecoveryCard key={row.id} row={row} money={money} />)}
          </div>}
        </>
      )}
    </section>
  );
}

function RecoveryCard({ row, rank, money }: { row: RecoveryRow; rank?: number; money: (n: number) => string }) {
  return <details className="rounded border border-zinc-200 px-4 py-3 text-sm">
    <summary className="cursor-pointer">
      <span className="font-semibold">{rank ? `#${rank} · ` : ""}{row.code}</span>
      <span className="ml-2">{row.status.replaceAll("-", " ")}{row.location ? ` · ${row.location}` : ""}</span>
      <span className="ml-2 font-medium">{row.estimate !== null ? money(row.estimate)
        : row.knownCost !== null ? `Partial: ${money(row.knownCost)}` : "Cost unknown"}</span>
    </summary>
    <div className="mt-3 space-y-2">
      <Link className="underline" href={`/vehicles/${encodeURIComponent(row.id)}`}>Open vehicle</Link>
      {row.gaps.length > 0 && <ul className="list-disc space-y-2 pl-5">{row.gaps.map((gap) => (
        <li key={gap}>
          {gap}
          {row.gapActions?.[gap]?.length > 0 && <div className="flex flex-wrap gap-x-3 gap-y-1">
            {row.gapActions[gap].map((action) => (
              <Link key={`${recoveryGapHref(action)}:${action.label}`} className="font-medium text-blue-700 underline" href={recoveryGapHref(action)}>
                {action.label}
              </Link>
            ))}
          </div>}
        </li>
      ))}</ul>}
      {row.orders.map((wo) => <div key={wo.id} className="border-t pt-2">
        <Link className="underline" href={`/work-orders?open=${encodeURIComponent(wo.id)}`}>{wo.number || "WO"} · {wo.title}</Link>
        <span className="ml-2 text-zinc-500">{wo.status} · {wo.priority}</span>
        {wo.procurement.length > 0 && <p className="text-zinc-600">{wo.procurement.map((p) =>
          `${p.ref} (${p.amount > 0 ? `${p.currency} ${p.amount.toLocaleString()}` : "unpriced"}, ${p.status || "status unknown"})`).join(" · ")}</p>}
      </div>)}
    </div>
  </details>;
}
