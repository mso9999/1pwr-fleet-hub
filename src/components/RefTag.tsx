import { refLabel, shortId } from "@/lib/human-ref";

/** Human-readable reference as the primary label; the short hex id is only a muted tooltip. */
export function RefTag({
  reference,
  id,
  className = "",
}: {
  reference?: string | null;
  id?: string | null;
  className?: string;
}): React.ReactElement {
  return (
    <span
      className={`font-mono text-[11px] text-zinc-600 ${className}`}
      data-testid="human-ref"
      title={id ? `ID ${shortId(id)}` : undefined}
    >
      {refLabel({ ref: reference, id })}
    </span>
  );
}
