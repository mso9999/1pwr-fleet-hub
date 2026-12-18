"use client";

import { useEffect, useRef, useState } from "react";
import type { MissionReviewChoice, MissionReviewRequired } from "@/lib/mission-submission-review";
import { Button } from "@/components/ui/button";

type Decision = MissionReviewChoice | { action: "edit"; missionId: string } | null;

function ReviewDialog({ review, onChoice }: { review: MissionReviewRequired; onChoice: (choice: Decision) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [reason, setReason] = useState("");
  useEffect(() => {
    ref.current?.showModal();
    const element = ref.current;
    return () => element?.close();
  }, []);
  return (
    <dialog ref={ref} aria-labelledby="mission-duplicate-review-title"
      className="w-[min(95vw,46rem)] max-h-[85vh] overflow-auto rounded-xl border border-zinc-300 bg-white p-5 shadow-xl backdrop:bg-black/40"
      onCancel={(e) => { e.preventDefault(); onChoice(null); }}>
      <h2 id="mission-duplicate-review-title" className="text-lg font-semibold text-zinc-900">Are you sure this is not a duplicate?</h2>
      <p className="mt-2 text-sm text-zinc-700">{review.error}</p>
      <ul className="mt-3 space-y-2">
        {review.missions.map((match) => (
          <li key={match.id} className="rounded border border-zinc-200 p-3 text-sm">
            <div className="font-medium">{match.title || match.destination}</div>
            <div className="text-zinc-600" title={match.id}>
              {match.id.slice(0, 8)} · {match.approval_status.replace(/_/g, " ")}
              {match.created_at ? ` · Filed ${match.created_at.slice(0, 10)}` : ""}
            </div>
            <div>{match.departure_location || "HQ"} → {match.destination}; {match.departure_date}{match.return_date ? ` to ${match.return_date}` : ""}</div>
            <div className="mt-1 text-zinc-600">
              {match.differences.length ? `Different: ${match.differences.join(", ")}.` : "Same title, origin and dates."}
            </div>
            {match.blockedReason && <p className="mt-1 text-amber-800">{match.blockedReason}</p>}
            <div className="mt-2 flex flex-wrap gap-2">
              {match.editable && <Button type="button" size="sm" variant="outline" onClick={() => onChoice({ action: "edit", missionId: match.id })}>
                Edit earlier mission instead
              </Button>}
              {match.replaceable && review.missions.length === 1 && <Button type="button" size="sm" variant="outline"
                onClick={() => onChoice({ action: "replace", token: review.reviewToken, missionId: match.id })}>
                Withdraw earlier and submit this one
              </Button>}
            </div>
          </li>
        ))}
      </ul>
      {review.missions.length > 1 && <p className="mt-2 text-sm text-zinc-600">Multiple matches. Resolve the earlier requests individually, or explain why this is separate.</p>}
      {review.missions.length > 0 && <div className="mt-4 flex flex-wrap items-end gap-2">
        <label className="flex min-w-0 grow flex-col gap-1 text-sm">
          Why is this a separate mission?
          <input className="rounded border px-2 py-1.5" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
        </label>
        <Button type="button" size="sm" disabled={reason.trim().length < 8}
          onClick={() => onChoice({ action: "separate", token: review.reviewToken, reason: reason.trim() })}>
          Keep both and submit
        </Button>
      </div>}
      <Button type="button" size="sm" variant="outline" className="mt-4" autoFocus onClick={() => onChoice(null)}>Back without submitting</Button>
    </dialog>
  );
}

export function useMissionSubmissionReview(openExisting: (id: string) => void | Promise<void>) {
  const [review, setReview] = useState<MissionReviewRequired | null>(null);
  const [dialogKey, setDialogKey] = useState(0);
  const resolve = useRef<((choice: Decision) => void) | null>(null);
  useEffect(() => () => resolve.current?.(null), []);

  async function submit(send: (choice?: MissionReviewChoice) => Promise<Response>): Promise<Response | null> {
    let response = await send();
    while (response.status === 409) {
      const body = await response.clone().json().catch(() => null) as MissionReviewRequired | null;
      if (body?.code !== "similar_mission_exists" || !Array.isArray(body.missions) || typeof body.reviewToken !== "string") break;
      const decision = await new Promise<Decision>((accept) => {
        resolve.current?.(null);
        resolve.current = accept;
        setReview(body);
        setDialogKey((key) => key + 1);
      });
      if (!decision) return null;
      if (decision.action === "edit") {
        await openExisting(decision.missionId);
        return null;
      }
      response = await send(decision);
    }
    return response;
  }

  const dialog = review && <ReviewDialog key={dialogKey} review={review} onChoice={(choice) => {
    resolve.current?.(choice);
    resolve.current = null;
    setReview(null);
  }} />;
  return { submit, dialog };
}
