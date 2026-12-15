import { useRef } from "react";
import { IconArchive, IconImport } from "../../components/icons";

interface Props {
  label: string;
  disabled: boolean;
  onChoose: (files: File[]) => void;
  description?: string;
  offerArchive?: boolean;
}

export function LocalJars({ label, disabled, onChoose, description, offerArchive }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const archive = useRef<HTMLInputElement>(null);
  function choose(field: HTMLInputElement) {
    const files = Array.from(field.files ?? []);
    field.value = "";
    if (files.length && !disabled) onChoose(files);
  }
  return <>
    <input ref={input} type="file" accept={offerArchive ? ".jar" : ".jar,.zip"} multiple hidden disabled={disabled}
      aria-label={label + "（选择文件）"} onChange={event => choose(event.currentTarget)} />
    <button type="button" disabled={disabled} aria-describedby={description} onClick={() => input.current?.click()}>
      <IconImport size={17} />{label}
    </button>
    {offerArchive && <>
      <input ref={archive} type="file" accept=".zip" multiple hidden disabled={disabled}
        aria-label="选择方屿模组 ZIP" onChange={event => choose(event.currentTarget)} />
      <button type="button" disabled={disabled} aria-describedby={description} onClick={() => archive.current?.click()}>
        <IconArchive size={17} />复用模组 ZIP
      </button>
    </>}
  </>;
}
