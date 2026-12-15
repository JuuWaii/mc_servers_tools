const name = "BlockIsle-Check.txt";
const active = new WeakMap<HTMLAnchorElement, string>();

// Only the link created for this synchronous save may pass the offline
// checker's navigation guard. Other links, including blob links, stay blocked.
export function isSummaryDownload(el: Element) {
  return el instanceof HTMLAnchorElement && el.download === name &&
    el.protocol === "blob:" && active.get(el) === el.getAttribute("href") && el.getAttribute("href") === el.href;
}

export function saveReportText(summary: string) {
  const url = URL.createObjectURL(new Blob([summary], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  try {
    link.href = url;
    link.download = name;
    active.set(link, url);
    document.body.append(link);
    link.click();
  } finally {
    active.delete(link);
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 15000);
  }
}
