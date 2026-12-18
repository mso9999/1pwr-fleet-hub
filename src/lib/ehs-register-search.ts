/** Search only entries already loaded from the approved operator register. */
type SearchableOperator = {
  display_name?: string | null;
  email?: string | null;
  hr_employee_id?: string | null;
};

function fold(value: unknown): string {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .trim();
}

function nameWords(value: unknown): string[] {
  return fold(value).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

function compactId(value: unknown): string {
  return fold(value).replace(/[^\p{L}\p{N}]+/gu, "");
}

export function searchEhsRegister<T extends SearchableOperator>(operators: T[], query: string): T[] {
  const search = fold(query);
  if (!search) return operators;
  const terms = nameWords(search);
  const idQuery = compactId(search);
  const isEmailQuery = search.includes("@");
  if (!terms.length && !isEmailQuery) return [];

  return operators.filter((operator) => {
    if (fold(operator.email).includes(search)) return true;
    if (isEmailQuery) return false;
    if (idQuery && compactId(operator.hr_employee_id).includes(idQuery)) return true;
    const words = nameWords(operator.display_name);
    return terms.every((term) => words.some((word) => word.includes(term)));
  });
}
