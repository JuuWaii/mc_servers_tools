import type { ManagedLoaderChoice } from "../../api/types";

// These cards are navigation hints only. Installation and cloning must still
// validate the server-side plan or active receipt, including the exact build.
export function choicesFor(core: string, rows?: ManagedLoaderChoice[]) {
  if (!Array.isArray(rows)) return [];
  return rows.filter(row => row?.source === core && typeof row.gameVersion === "string" &&
    /^\d{1,4}(?:\.\d{1,4}){1,2}$/.test(row.gameVersion) && typeof row.build === "string" &&
    /^\d{1,5}(?:\.\d{1,5}){1,4}$/.test(row.build) && Number.isInteger(row.javaMajor) &&
    row.javaMajor > 0 && row.javaMajor < 100)
    .filter((row, i, all) => all.findIndex(r => r.gameVersion === row.gameVersion) === i).slice(0, 8);
}
