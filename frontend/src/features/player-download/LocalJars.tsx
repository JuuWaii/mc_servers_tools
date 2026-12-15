import { useRef } from "react";
import { IconImport } from "../../components/icons";

interface Props {
  label: string;
  disabled: boolean;
  onChoose: (files: File[]) => void;
  description?: string;
}

export function LocalJars({ label, disabled, onChoose, description }: Props) {
  const input = useRef<HTMLInputElement>(null);
  return <>
    <input ref={input} type="file" accept=".jar" multiple hidden disabled={disabled} aria-label={label + "（选择文件）"}
      onChange={event => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = "";
        if (files.length && !disabled) onChoose(files);
      }} />
    <button type="button" disabled={disabled} aria-describedby={description} onClick={() => input.current?.click()}>
      <IconImport size={17} />{label}
    </button>
  </>;
}
