import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { ApiClient } from "../../api/client";
import { describeApiError } from "../../api/errors";
import { Dialog } from "../../components/dialog";
import { IconTerminal } from "../../components/icons";
import { Button } from "../../components/primitives";
import { completeCommand, getCommandCompletion } from "./command-completion";

const sensitive = /(?:^|[\s:])(?:login|register|auth|password|changepassword|token|secret|apikey|key)(?:\s|=|$)/i;
const confirmCommand = /^(?:[\w.-]+:)?(?:ban(?:-ip)?|deop|kick|kill|op|pardon(?:-ip)?|reload|stop|save-off|whitelist)(?:\s|$)/i;

export function CommandBar({ api, instanceId, instanceName, players, canSend, onNotify }: {
  api: ApiClient; instanceId: string; instanceName: string; players: string[];
  canSend: boolean; onNotify: (message: string) => void;
}) {
  const [value, setValue] = useState("");
  const [matches, setMatches] = useState<ReturnType<typeof getCommandCompletion> | null>(null);
  const [choice, setChoice] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const caret = useRef<number | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [review, setReview] = useState<string | null>(null);
  // Kept only for the lifetime of this instance's console.
  const history = useRef<string[]>([]);
  const position = useRef(-1);
  const draft = useRef("");
  const command = value.trim().replace(/^\//, "").trim();

  useLayoutEffect(() => {
    if (caret.current === null) return;
    input.current?.focus();
    input.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  });

  function choose(option: string) {
    if (!matches) return;
    const next = completeCommand(value, matches, option);
    caret.current = next.caret;
    setValue(next.value);
    setMatches(null);
    position.current = -1;
  }

  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229 || sending ||
        event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const direction = event.key === "ArrowUp" ? 1 : event.key === "ArrowDown" ? -1 : 0;
    if (matches) {
      if (direction) setChoice(i => (i - direction + matches.options.length) % matches.options.length);
      else if (event.key === "Escape") setMatches(null);
      else if (event.key === "Enter" || event.key === "Tab") choose(matches.options[choice]!);
      else { setMatches(null); return; }
      event.preventDefault();
    } else if (direction && history.current.length) {
      event.preventDefault();
      if (position.current === -1) draft.current = value;
      position.current = Math.max(-1, Math.min(history.current.length - 1, position.current + direction));
      const next = history.current[position.current] ?? draft.current;
      caret.current = next.length;
      setValue(next);
    } else if (event.key === "Tab" && value.trim()) {
      const next = getCommandCompletion(value, event.currentTarget.selectionStart ?? value.length, players);
      if (!next.options.length) return;
      event.preventDefault();
      position.current = -1;
      if (next.options.length === 1) {
        const result = completeCommand(value, next, next.options[0]!);
        caret.current = result.caret;
        setValue(result.value);
      } else {
        setMatches(next);
        setChoice(0);
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) submit();
    }
  }

  function submit() {
    if (!canSend || !command || sending || composing.current) return;
    setMatches(null);
    if (confirmCommand.test(command)) setReview(command);
    else void send(command);
  }

  async function send(text: string) {
    if (!canSend || sending || text !== command) return;
    setReview(null);
    setSending(true);
    setError(null);
    try {
      const result = await api.sendConsole(instanceId, text);
      if (result?.accepted === false) throw new Error("服务器未接收命令");
      if (!sensitive.test(text) && history.current[0] !== value.trim()) {
        history.current = [value.trim(), ...history.current].slice(0, 50);
      }
      position.current = -1;
      draft.current = "";
      setValue("");
      onNotify("命令已发送，可在日志中查看结果。");
    } catch (caught) {
      setError(caught);
    } finally {
      setSending(false);
      input.current?.focus();
    }
  }

  return <div className="command-bar">
    <div className="console__input">
      <IconTerminal size={15} />
      <input ref={input} value={value} autoComplete="off" spellCheck={false} maxLength={2000}
        onCompositionStart={() => { composing.current = true; setMatches(null); }}
        onCompositionEnd={() => { composing.current = false; }}
        onChange={event => { setValue(event.target.value); setMatches(null); position.current = -1; }}
        onFocus={e => e.currentTarget.closest(".command-bar")?.scrollIntoView?.({ block: "nearest" })}
        onClick={() => setMatches(null)} onKeyDown={keyDown}
        role="combobox" aria-label="控制台命令" aria-expanded={Boolean(matches)} aria-autocomplete="list"
        aria-controls={matches ? "minecraft-console-completions" : undefined}
        aria-activedescendant={matches ? `minecraft-console-choice-${choice}` : undefined}
        placeholder="输入命令，Tab 补全" readOnly={sending} disabled={!canSend} />
      <Button onClick={submit} variant="secondary" disabled={!canSend || sending || !command}>
        {sending ? "发送中…" : "发送"}
      </Button>
    </div>
    {matches && <ul id="minecraft-console-completions" className="command-completions" role="listbox" aria-label="命令补全">
      {matches.options.map((option, index) => <li key={option} id={`minecraft-console-choice-${index}`} role="option" aria-selected={index === choice}>
        <Button variant={index === choice ? "secondary" : "ghost"} onClick={() => choose(option)}>{option}</Button>
      </li>)}
    </ul>}
    {error ? <p className="inline-note" role="alert">{describeApiError(error).title}　{describeApiError(error).detail}</p> : null}
    <p className="console__hint">Enter 发送 · ↑ ↓ 查看本次历史 · 命令会记入审计，请勿输入密钥</p>
    <Dialog open={review !== null} title="确认执行命令" destructive onClose={() => setReview(null)}
      footer={<><Button onClick={() => setReview(null)} data-cancel="true">取消</Button>
        <Button variant="danger" disabled={!canSend || !review || review !== command} onClick={() => review && void send(review)}>确认发送</Button></>}>
      <p>将在「{instanceName}」执行以下命令，请核对目标和参数。</p>
      <code className="command-review">{review}</code>
    </Dialog>
  </div>;
}
