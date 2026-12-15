"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { jsonHeadersWithBearer } from "@/lib/client-bearer";
import { useT } from "@/i18n/locale-context";

/**
 * "Cancel trip (did not travel)". Rendered only when the server said the signed-in user may cancel
 * (`viewer_can_cancel` / `unclosed_can_cancel`) and the trip has not departed; the route checks again.
 */
export function CancelTripButton({
  tripId,
  hasMission,
  onDone,
  className,
}: {
  tripId: string;
  hasMission: boolean;
  onDone: () => void;
  className?: string;
}): React.ReactElement {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [closeMission, setCloseMission] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/trips/${encodeURIComponent(tripId)}/cancel`, {
        method: "POST",
        headers: await jsonHeadersWithBearer(),
        body: JSON.stringify({ reason: reason.trim(), closeMission: hasMission ? closeMission : false }),
      });
      if (!res.ok) {
        const j = (await res.json().catch(() => ({}))) as { error?: string };
        setError(j.error || t("unclosed.cancel.failed"));
        return;
      }
      setOpen(false);
      setReason("");
      onDone();
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-testid="next-action-cancel_trip"
        className={className}
        onClick={(e) => {
          e.stopPropagation();
          setOpen(true);
        }}
      >
        {t("unclosed.cancel.button")}
      </Button>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby={`cancel-trip-title-${tripId}`}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="w-full max-w-md space-y-3 rounded-xl bg-white p-4 shadow-xl">
            <h2 id={`cancel-trip-title-${tripId}`} className="text-base font-semibold text-zinc-900">
              {t("unclosed.cancel.title")}
            </h2>
            <p className="text-sm text-zinc-600">{t("unclosed.cancel.body")}</p>
            <label className="block text-xs font-medium text-zinc-600">
              {t("unclosed.cancel.reasonLabel")}
              <textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={500}
                rows={2}
                className="mt-1 w-full rounded-lg border border-zinc-200 px-2 py-1.5 text-sm"
              />
            </label>
            {hasMission && (
              <label className="flex items-center gap-2 text-sm text-zinc-700">
                <input type="checkbox" checked={closeMission} onChange={(e) => setCloseMission(e.target.checked)} />
                {t("unclosed.cancel.closeMission")}
              </label>
            )}
            {error && <p className="text-sm text-red-700">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setOpen(false)}>
                {t("unclosed.cancel.keep")}
              </Button>
              <Button type="button" size="sm" disabled={busy} onClick={() => void confirm()}>
                {t("unclosed.cancel.confirm")}
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
