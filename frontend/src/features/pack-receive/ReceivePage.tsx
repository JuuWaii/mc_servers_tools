import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ConsoleMark, WorldArt } from "../../components/WorldArt";
import { IconCheck, IconDownload, IconShield } from "../../components/icons";
import { Button } from "../../components/primitives";
import { browserProblem, redeem } from "./receive";
import { uncertain, type VerifiedPack } from "./transport";
import { ClaimTools } from "./ClaimTools";
import "./receive.css";

type Phase = "input" | "receiving" | "ready";

export function ReceivePage() {
  const [phase, setPhase] = useState<Phase>("input");
  const [tools, setTools] = useState(false);
  const [notice, setNotice] = useState("");
  const [filled, setFilled] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const result = useRef<HTMLHeadingElement>(null);
  const pending = useRef<AbortController | null>(null);
  const file = useRef<VerifiedPack | null>(null);
  const url = useRef("");
  const problem = browserProblem();

  function discard() {
    pending.current?.abort();
    pending.current = null;
    if (input.current) input.current.value = "";
    file.current = null;
    if (url.current) URL.revokeObjectURL(url.current);
    url.current = "";
  }

  function clear(message = "") {
    discard();
    setTools(false);
    setFilled(false);
    setPhase("input");
    setNotice(message);
  }

  useLayoutEffect(() => {
    const title = document.title;
    document.title = "领取客户端包 · 方屿 BlockIsle";
    const root = document.documentElement;
    const previous = root.dataset.theme;
    const theme = window.matchMedia?.("(prefers-color-scheme: dark)");
    const apply = () => { root.dataset.theme = theme?.matches ? "dark" : "light"; };
    apply();
    theme?.addEventListener("change", apply);
    // A pasted URL must never become a source of credentials or a route into
    // the console. Discard extraneous parameters without interpreting them.
    function cleanAddress() {
      if (location.search || location.hash !== "#get-pack") {
        clear(pending.current ? uncertain : "已忽略网址中的附加内容。请单独输入领取码。");
        history.replaceState(null, "", location.pathname + "#get-pack");
      }
    }
    cleanAddress();
    const hide = () => flushSync(() => clear(pending.current ? uncertain : ""));
    window.addEventListener("pagehide", hide);
    window.addEventListener("hashchange", cleanAddress);
    return () => {
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("hashchange", cleanAddress);
      theme?.removeEventListener("change", apply);
      if (previous === undefined) delete root.dataset.theme;
      else root.dataset.theme = previous;
      document.title = title;
      discard();
    };
  }, []);

  useLayoutEffect(() => {
    if (phase === "ready") result.current?.focus();
    else if (phase === "input" && notice) input.current?.focus();
  }, [phase, notice, tools]);

  function save() {
    if (!file.current) return;
    const link = document.createElement("a");
    try {
      url.current ||= URL.createObjectURL(file.current.blob);
      link.href = url.current;
      link.download = file.current.name;
      document.body.append(link);
      link.click();
      setNotice("");
    } catch {
      setNotice("浏览器未能开始下载。请允许下载后再次保存，无需重新领取。");
    } finally {
      link.remove();
    }
  }

  function receive() {
    if (!input.current || pending.current || file.current || problem) return;
    const controller = new AbortController();
    pending.current = controller;
    setFilled(false);
    setPhase("receiving");
    setNotice("");
    const timer = window.setTimeout(() => clear(uncertain), 45_000);
    controller.signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
    try {
      void redeem(input.current.value, controller.signal).then(reply => {
        if (pending.current !== controller) return;
        window.clearTimeout(timer);
        pending.current = null;
        if ("error" in reply) return clear(reply.error);
        file.current = reply.file;
        setPhase("ready");
        save();
      });
    } catch {
      clear(uncertain);
    } finally {
      input.current.value = "";
    }
  }

  if (tools && phase === "ready" && file.current) {
    return <ClaimTools file={file.current} onClose={() => setTools(false)} />;
  }

  return <main className="pack-receive" aria-labelledby="receive-title">
    <div className="receive-card">
      <header>
        <div className="receive-brand"><ConsoleMark /> 方屿 <span>BlockIsle</span></div>
        <WorldArt />
      </header>
      <section>
        <h1 id="receive-title">领取客户端包</h1>
        {problem ? <p role="alert">{problem}</p> : phase === "ready" ? <>
          <h2 tabIndex={-1} ref={result}><IconCheck /> 文件已通过 SHA-256 校验</h2>
          <p className="receive-name">{file.current?.name}</p>
          <p role="status">请查看浏览器下载记录。若下载被拦截或已取消，可在本页再次保存。离开或刷新后副本会清除。</p>
          <Button variant="primary" onClick={() => setTools(true)}>用这份清单下载模组</Button>
          <Button onClick={save}><IconDownload /> 再次保存</Button>
          <Button variant="ghost" onClick={() => clear("已清除本页副本，已下载的文件不受影响。")}>清除本页副本</Button>
        </> : <>
          <p>无需登录。请在玩游戏的设备上用浏览器打开此页，只领取来自可信服主的文件。</p>
          <form autoComplete="off" onSubmit={event => { event.preventDefault(); receive(); }}>
            <label htmlFor="pack-code">一次性领取码<span>签发后 15 分钟有效</span></label>
            <input ref={input} id="pack-code" type="password" autoComplete="off" spellCheck={false}
              className="field__input" placeholder="输入或粘贴 BP1 开头的领取码" maxLength={65}
              disabled={phase === "receiving"} aria-describedby="receive-help"
              onChange={event => { setFilled(Boolean(event.currentTarget.value.trim())); setNotice(""); }} />
            {phase === "receiving"
              ? <><p role="status">正在接收并校验文件…</p><Button onClick={() => clear("已取消领取。领取码可能已使用，请向服主确认。")}>取消领取</Button></>
              : <Button type="submit" variant="primary" disabled={!filled}><IconDownload /> 领取并下载</Button>}
            <p id="receive-help"><IconShield size={15} /> <span>领取码仅可用一次，提交后立即清空。请勿转发或输入管理员令牌。</span></p>
          </form>
        </>}
        {notice && <p role="alert">{notice}</p>}
      </section>
      <footer>
        <h2>下载后如何安装？</h2>
        <ol>
          <li>打开 Prism Launcher 等兼容启动器，选择「添加实例」→「导入」，选中下载的 <code>.mrpack</code> 文件。</li>
          <li>让启动器下载所需文件，用自己的游戏账号启动新实例。向服主单独获取服务器地址。</li>
        </ol>
        {phase !== "ready" && <p>进服遇到模组问题？<a href="/app/#check-pack" target="_blank" rel="noopener noreferrer">在本机核对模组</a>
          {" · "}<a href="/app/BlockIsle-Mods.html" target="_blank" rel="noopener noreferrer">下载缺少的模组</a></p>}
      </footer>
    </div>
  </main>;
}
