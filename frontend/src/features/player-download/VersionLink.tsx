import type { ExpectedMod } from "../client-pack/verify";
import { playerPath } from "./claim";
import { modrinthVersionPage } from "./engine";

export function VersionLink({ mod }: { mod: ExpectedMod }) {
  const href = modrinthVersionPage(mod);
  const label = mod.title + " 的 Modrinth 版本页";
  // The embedded tool deliberately cannot open pop-ups. Offer a selectable
  // address without asking for clipboard access or leaving the download.
  if (location.pathname === playerPath) return <details className="pd-source">
    <summary aria-label={label + "地址"}>版本地址</summary>
    <p>复制到新标签页查看</p>
    <code>{href}</code>
  </details>;
  return <a href={href} target="_blank" rel="noopener noreferrer" aria-label={label}>版本页 ↗</a>;
}
