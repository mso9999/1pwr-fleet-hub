"use client";

import Link from "next/link";
import { Button } from "@/components/ui/button";
import type { NextAction } from "@/lib/request-next-action";

/**
 * The per-row "next action": a button/link when the user may act, a muted
 * "Waiting on <role>" label when someone else owns the step, nothing otherwise.
 * `onModal` runs the page's existing handler for actions that are modals/inline panels.
 */
export function NextActionControl({
  action,
  t,
  onModal,
  showNoAction = false,
}: {
  action: NextAction;
  t: (path: string) => string;
  onModal?: () => void;
  showNoAction?: boolean;
}): React.ReactElement | null {
  const stop = (e: React.SyntheticEvent): void => e.stopPropagation();

  if (action.allowed && action.labelKey) {
    const label = t(action.labelKey);
    if (action.href) {
      return (
        <Link
          href={action.href}
          onClick={stop}
          data-testid={`next-action-${action.kind}`}
          className="inline-flex h-8 items-center rounded-lg bg-zinc-900 px-3 text-xs font-medium text-white hover:bg-zinc-700 touch-manipulation"
        >
          {label}
        </Link>
      );
    }
    if (onModal) {
      return (
        <Button
          type="button"
          size="sm"
          data-testid={`next-action-${action.kind}`}
          onClick={(e) => {
            stop(e);
            onModal();
          }}
          className="touch-manipulation"
        >
          {label}
        </Button>
      );
    }
  }

  if (!action.allowed && action.waitingOnRole) {
    return (
      <span className="text-xs text-zinc-500" data-testid="next-action-waiting">
        {t(`requestNext.waiting.${action.waitingOnRole}`)}
      </span>
    );
  }

  if (showNoAction && action.kind === "none") {
    return (
      <span className="text-xs text-zinc-400" data-testid="next-action-none">
        {t("requestNext.noFurtherAction")}
      </span>
    );
  }
  return null;
}
