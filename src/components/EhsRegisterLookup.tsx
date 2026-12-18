"use client";

import React, { useMemo, useRef, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { searchEhsRegister } from "@/lib/ehs-register-search";

type RegisterRow = {
  display_name?: string | null;
  email?: string | null;
  hr_employee_id?: string | null;
};

export function EhsRegisterLookup<T extends RegisterRow>({
  rows, loading, error, query, onQueryChange, canEdit, t, renderRow,
}: {
  rows: T[];
  loading: boolean;
  error: string | null;
  query: string;
  onQueryChange: (query: string) => void;
  canEdit: boolean;
  t: (path: string) => string;
  renderRow: (row: T, index: number) => ReactNode;
}): React.ReactElement {
  const inputRef = useRef<HTMLInputElement>(null);
  const key = (suffix: string) => t(`ehsOperator.registerSearch.${suffix}`);
  const matches = useMemo(() => searchEhsRegister(rows, query), [rows, query]);
  const count = query.trim()
    ? key("count").replace("{matched}", String(matches.length)).replace("{total}", String(rows.length))
    : key("total").replace("{total}", String(rows.length));

  return (
    <section aria-labelledby="ehs-register-search-label" className="space-y-3">
      <div className="rounded-lg border border-zinc-200 bg-white p-4">
        <label id="ehs-register-search-label" htmlFor="ehs-register-search" className="text-sm font-semibold text-zinc-800">
          {key("label")}
        </label>
        <p id="ehs-register-search-help" className="mt-1 text-sm text-zinc-600">{key("help")}</p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1 sm:max-w-md">
            <Input
              id="ehs-register-search"
              ref={inputRef}
              type="search"
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder={key("placeholder")}
              aria-describedby="ehs-register-search-help"
              aria-controls="ehs-register-results"
              autoComplete="off"
            />
          </div>
          {query && (
            <Button type="button" variant="outline" onClick={() => {
              onQueryChange("");
              inputRef.current?.focus();
            }}>
              {key("clear")}
            </Button>
          )}
        </div>
        <p role="status" className="mt-2 text-sm text-zinc-600">{!loading && !error ? count : null}</p>
      </div>
      <div id="ehs-register-results" aria-busy={loading}>
        {loading ? (
          <p className="text-zinc-500">{key("loading")}</p>
        ) : error ? (
          <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">{error}</div>
        ) : rows.length === 0 ? (
          <p className="text-zinc-500">{key(canEdit ? "emptyEditable" : "empty")}</p>
        ) : matches.length === 0 ? (
          <p className="rounded-lg border border-zinc-200 bg-zinc-50 px-4 py-3 text-sm text-zinc-700">{key("noMatches")}</p>
        ) : (
          <div className="space-y-4" data-tutorial="tutorial-ehs-drivers-list">{matches.map(renderRow)}</div>
        )}
      </div>
    </section>
  );
}
