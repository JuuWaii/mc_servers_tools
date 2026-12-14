import { useState, type DragEvent } from "react";

// Only consume local files dropped on this region. A pasted URL or browser
// link must never be followed as a file source.
export function useFileDrop(enabled: boolean, receive: (transfer: DataTransfer) => void) {
  const [over, setOver] = useState(false);
  const accepts = (e: DragEvent<HTMLElement>) => enabled && Array.from(e.dataTransfer.types).includes("Files");
  return {
    "data-drop-active": enabled && over ? "true" : undefined,
    onDragEnter(e: DragEvent<HTMLElement>) {
      e.preventDefault();
      setOver(accepts(e));
    },
    onDragOver(e: DragEvent<HTMLElement>) {
      e.preventDefault();
      e.dataTransfer.dropEffect = accepts(e) ? "copy" : "none";
    },
    onDragLeave(e: DragEvent<HTMLElement>) {
      if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setOver(false);
    },
    onDrop(e: DragEvent<HTMLElement>) {
      e.preventDefault();
      e.stopPropagation();
      setOver(false);
      if (accepts(e)) receive(e.dataTransfer);
    },
  };
}

export function droppedPack(transfer: DataTransfer) {
  if (transfer.files.length !== 1) return null;
  const source = transfer.items?.[0];
  if (source?.webkitGetAsEntry?.()?.isDirectory) return null;
  return transfer.files[0] ?? null;
}
