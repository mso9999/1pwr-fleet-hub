"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useAuth } from "@/lib/auth-context";
import { useLocaleContext } from "@/i18n/locale-context";
import { jsonHeadersWithBearer } from "@/lib/client-bearer";
import { useTutorial } from "@/components/tutorial/tutorial-context";
import { recoveryGapHref, type RecoveryGapAction } from "@/lib/recovery-gap-links";
import type { RecoveryLoginPrompt } from "@/lib/recovery-login-prompt";

const copy = {
  en: {
    title: "Fleet triage at sign-in", down: "Vehicles down", incomplete: "Need costing or diagnosis",
    first: "Lowest documented cost", recommended: "Start here per the current SITREP",
    stale: "The evidence changed after the last SITREP. Use the live queue.",
    none: "No SITREP review yet. Use the live queue.",
    current: "The current SITREP kept the cost order.",
    open: "Open Fleet Triage", later: "Not now", addWo: "Create work order", reviewVehicle: "Review vehicle",
    addPr: "Open a new PR", reviewPr: "Review existing PR", reviewWo: "Review work order",
    diagnosis: "Record diagnosis", parts: "Update parts or cost", procurement: "Review procurement",
  },
  fr: {
    title: "Triage flotte à la connexion", down: "Véhicules immobilisés", incomplete: "Coût ou diagnostic à compléter",
    first: "Coût documenté le plus bas", recommended: "Priorité du SITREP en cours",
    stale: "Les données ont changé depuis le dernier SITREP. Consultez la file à jour.",
    none: "Pas encore de revue SITREP. Consultez la file à jour.",
    current: "Le SITREP en cours conserve l’ordre par coût.",
    open: "Ouvrir Fleet Triage", later: "Plus tard", addWo: "Créer un ordre de travail", reviewVehicle: "Vérifier le véhicule",
    addPr: "Ouvrir une DA", reviewPr: "Consulter la DA existante", reviewWo: "Vérifier l’ordre de travail",
    diagnosis: "Renseigner le diagnostic", parts: "Mettre à jour les pièces ou le coût", procurement: "Vérifier les achats",
  },
};

function label(a: RecoveryGapAction, t: typeof copy.en): string {
  switch (a.kind) {
    case "createWorkOrder": return t.addWo;
    case "vehicle": return t.reviewVehicle;
    case "createPurchaseRequest": return t.addPr;
    case "purchaseRequest": return t.reviewPr;
    case "workOrder": return a.section === "status" ? t.reviewWo : t[a.section];
  }
}

type Prompt = { org: { id: string; name: string }; prompt: RecoveryLoginPrompt };

export function FleetTriageLoginPrompt({ blocked }: { blocked: boolean }) {
  const { user, firebaseUser, organizationId, isLoading } = useAuth();
  const { locale } = useLocaleContext();
  const tutorial = useTutorial();
  const path = usePathname();
  const t = copy[locale];
  const dialog = useRef<HTMLDialogElement>(null);
  const handled = useRef("");
  const [data, setData] = useState<(Prompt & { key: string }) | null>(null);
  const authTime = firebaseUser?.metadata.lastSignInTime;
  const key = user && authTime && organizationId === user.organizationId ?
    `fleet-triage-login:${user.id}:${organizationId}:${authTime}` : "";
  const ready = !!key && !isLoading && !blocked && !tutorial.active && path === "/";

  useEffect(() => {
    if (!ready || handled.current === key) return;
    try { if (sessionStorage.getItem("fleet-triage-last-login") === key) return; } catch { /* private mode */ }
    const cancel = new AbortController();
    void (async () => {
      try {
        const result = await fetch(`/api/triage/recovery?org=${encodeURIComponent(organizationId)}&prompt=1`, {
          headers: await jsonHeadersWithBearer(), signal: cancel.signal, cache: "no-store",
        });
        if (result.status === 204) {
          if (!cancel.signal.aborted) handled.current = key;
          return;
        }
        if (!result.ok) return;
        const value = await result.json() as Prompt;
        if (cancel.signal.aborted || value.org.id !== organizationId) return;
        handled.current = key;
        if (value.prompt) setData({ ...value, key });
      } catch { /* Login and Fleet Triage still work when a reminder cannot load. */ }
    })();
    return () => cancel.abort();
  }, [ready, key, organizationId]);

  const show = !!data && data.key === key && ready;
  useEffect(() => {
    const node = dialog.current;
    if (!show || !node || node.open) return;
    node.showModal();
    try { sessionStorage.setItem("fleet-triage-last-login", key); } catch { /* in-memory fallback */ }
  }, [show, key]);

  if (!show || !data) return null;
  const { org, prompt } = data;
  return (
    <dialog ref={dialog} onClose={() => setData(null)} aria-labelledby="fleet-triage-login-title"
      className="m-auto w-[calc(100%-2rem)] max-w-lg rounded-xl bg-white p-5 shadow-xl backdrop:bg-black/50">
      <h2 id="fleet-triage-login-title" className="text-lg font-semibold">{t.title} · {org.name}</h2>
      <p className="mt-2 text-sm">{t.down}: <strong>{prompt.down}</strong> · {t.incomplete}: <strong>{prompt.incomplete}</strong></p>
      {prompt.first && <p className="mt-2 text-sm">{prompt.review === "recommended" ? t.recommended : t.first}: <strong>{prompt.first}</strong></p>}
      {prompt.review !== "recommended" && <p className="mt-2 text-sm text-zinc-600">{t[prompt.review]}</p>}
      {prompt.next.length > 0 && <ul className="mt-3 space-y-2 text-sm">
        {prompt.next.map(({ code, vehicleId, action }) => (
          <li key={vehicleId}><span className="font-medium">{code}</span>:{" "}
            <Link href={recoveryGapHref(action)} className="text-blue-700 underline" onClick={() => dialog.current?.close()}>
              {label(action, t)}
            </Link>
          </li>
        ))}
      </ul>}
      <div className="mt-5 flex flex-wrap justify-end gap-3">
        <button type="button" className="rounded border px-3 py-2" onClick={() => dialog.current?.close()}>{t.later}</button>
        <Link href="/triage" className="rounded bg-blue-700 px-3 py-2 font-medium text-white" onClick={() => dialog.current?.close()}>{t.open}</Link>
      </div>
    </dialog>
  );
}
