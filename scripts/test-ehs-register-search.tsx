import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EhsRegisterLookup } from "../src/components/EhsRegisterLookup";
import { searchEhsRegister } from "../src/lib/ehs-register-search";
import { messages, type Locale } from "../src/i18n/messages";

const rows = [
  { id: "first", display_name: "Élodie-Jeanne van Dijk", email: "elodie.vd@example.invalid", hr_employee_id: "BJ-00271" },
  { id: "second", display_name: "Relebohile Habi", email: "rhabi@example.invalid", hr_employee_id: "LS-00011" },
  { id: "third", display_name: "Neo", email: null, hr_employee_id: null },
];

const ids = (query: string) => searchEhsRegister(rows, query).map((row) => row.id);
assert.deepEqual(ids(""), ["first", "second", "third"]);
assert.deepEqual(ids("diJk elodie"), ["first"]);
assert.deepEqual(ids("Habi Rele"), ["second"]);
assert.deepEqual(ids("  VAN  JEANNE  "), ["first"]);
assert.deepEqual(ids("ELODIE.VD@EXAMPLE"), ["first"]);
assert.deepEqual(ids("BJ 00271"), ["first"]);
assert.deepEqual(ids("00011"), ["second"]);
assert.deepEqual(ids("unregistered driver"), []);
assert.deepEqual(ids("--"), []);
assert.deepEqual(ids("Elodie Habi"), []);

const render = (query: string, language: Locale = "en", overrides: { loading?: boolean; empty?: boolean; error?: string } = {}) => {
  const labels = messages[language].ehsOperator.registerSearch;
  const t = (path: string) => labels[path.split(".").at(-1) as keyof typeof labels];
  return renderToStaticMarkup(
    <EhsRegisterLookup rows={overrides.empty ? [] : rows} query={query} onQueryChange={() => {}} canEdit={false}
      loading={!!overrides.loading} error={overrides.error || null} t={t}
      renderRow={(row) => <article key={row.id} id={row.id}>{row.display_name}</article>} />
  );
};
const matching = render("habi rele");
assert.match(matching, /for="ehs-register-search"/);
assert.match(matching, /type="search"/);
assert.match(matching, /aria-controls="ehs-register-results"/);
assert.match(matching, /role="status"[^>]*>Showing 1 of 3 records/);
assert.match(matching, /Clear register search/);
assert.match(matching, /id="second"/);
assert.doesNotMatch(matching, /id="first"/);

assert.match(render("not in register"), /No register records match/);
assert.match(render("", "fr", { empty: true }), /Aucun conducteur inscrit/);
assert.match(render("neo", "fr"), /Résultats : 1 sur 3/);
assert.match(render("neo", "en", { loading: true }), /aria-busy="true"/);
assert.doesNotMatch(render("neo", "en", { error: "Network error" }), /id="third"/);

const page = readFileSync("src/app/ehs-approved-drivers/page.tsx", "utf8");
assert.match(page, /<EhsRegisterLookup\s+rows=\{registerOrg === organizationId \? operators : \[\]\}/);
assert.match(page, /query=\{registerSearch\}/);
assert.match(page, /value=\{hrFilter\}/);
assert.match(page, /<OperatorCard/);
console.log("EHS register search passed: reordered names, accents, email, HR ID, accessible labels, EN/FR, role-facing state and page wiring.");
