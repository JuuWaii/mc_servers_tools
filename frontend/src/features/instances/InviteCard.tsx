import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../components/primitives";
import { gameAddress, invitation } from "./gameInvite";

function draw(canvas: HTMLCanvasElement, address: string, edition: string, logo?: HTMLImageElement) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const rows = address.match(/.{1,38}/g)!;
  const height = 442 + 48 * (rows.length - 1);
  canvas.width = 1100;
  canvas.height = height;
  const horizon = ctx.createLinearGradient(0, 0, 1050, 510);
  horizon.addColorStop(0, "#123555");
  horizon.addColorStop(1, "#075e66");
  ctx.fillStyle = horizon;
  ctx.fillRect(0, 0, canvas.width, height);
  // A short isometric shoreline, on the card only. No instance art or user data.
  for (let i = 0; i < 9; i++) {
    const x = 1060 - 42 * i;
    const y = 105 + (i % 3) * 20 - Math.floor(i / 3) * 9;
    ctx.fillStyle = ["#117478", "#188686", "#339a8f"][i % 3]!;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + 41, y - 20);
    ctx.lineTo(x + 82, y);
    ctx.lineTo(x + 41, y + 20);
    ctx.fill();
  }
  if (logo) ctx.drawImage(logo, 42, 28, 84, 84);
  ctx.fillStyle = "#e7fcf4";
  ctx.font = "bold 34px system-ui, sans-serif";
  ctx.fillText("方屿   /   一起来玩", logo ? 148 : 56, 82);
  ctx.fillStyle = "#acffdf";
  ctx.font = "bold 36px system-ui, sans-serif";
  ctx.fillText("Minecraft   " + edition, 56, 172, 980);
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold " + (address.length > 28 ? 42 : 54) + "px ui-monospace, monospace";
  rows.forEach((row, i) => ctx.fillText(row, 56, 249 + 48 * i, 992));
  ctx.fillStyle = "#9dcdce";
  ctx.fillRect(56, height - 146, 988, 2);
  ctx.fillStyle = "#ebffff";
  ctx.font = "bold 33px system-ui, sans-serif";
  ctx.fillText("多人游戏   →   添加服务器   →   填写游戏地址", 56, height - 88, 986);
  ctx.font = "29px system-ui, sans-serif";
  ctx.fillText("收到玩家套件时，先用启动器导入其中的 .mrpack。", 56, height - 37, 986);
}

function Preview({ address, edition }: { address: string; edition: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [message, setMessage] = useState("");
  const [textOnly, setTextOnly] = useState(false);
  const text = invitation(edition, address);
  const canImage = typeof ClipboardItem === "function" && typeof navigator.clipboard?.write === "function";
  useLayoutEffect(() => {
    const target = canvas.current;
    if (!target || !canImage) return;
    draw(target, address, edition);
    const icon = new Image();
    icon.onload = () => draw(target, address, edition, icon);
    icon.src = "./blockisle.png";
    return () => { icon.onload = null; };
  }, [address, edition, canImage]);
  async function copy(asImage: boolean) {
    try {
      if (asImage) {
        const png = new Promise<Blob>((resolve, reject) => {
          if (!canvas.current || canvas.current.width !== 1100) { reject(); return; }
          canvas.current.toBlob(blob => blob ? resolve(blob) : reject(), "image/png");
        });
        await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      } else {
        await navigator.clipboard.writeText(text);
      }
      setTextOnly(false);
      setMessage(asImage ? "邀请图已复制，可粘贴到聊天窗口。" : "邀请文字已复制。");
    } catch {
      setTextOnly(true);
      setMessage("无法使用剪贴板，请手动复制下面的邀请文字。");
    }
  }
  return <>
    {canImage && <canvas ref={canvas} role="img" aria-label={text} />}
    <div className="join__actions">
      <Button variant="primary" onClick={() => void copy(false)}>复制邀请文字</Button>
      {canImage && <Button onClick={() => void copy(true)}>复制邀请图</Button>}
    </div>
    {message && <p role="status">{message}</p>}
    {(textOnly || !canImage) && <textarea readOnly rows={5} aria-label="邀请文字" onFocus={e => e.target.select()} value={text} />}
  </>;
}

export function InviteCard({ edition, enabled }: { edition: string; enabled: boolean }) {
  const [input, change] = useState("");
  const address = gameAddress(input);
  return <details className="join__invite">
    <summary>邀请朋友 · 已有游戏转发地址</summary>
    <div className="join__stack">
      <p>方屿默认只监听本机。请填你已配置的游戏入口，勿填管理网址、配对码或密钥。这里不会开放端口，也不会测试外部连接。</p>
      <label>朋友使用的游戏地址
        <textarea autoComplete="off" autoCorrect="off" autoCapitalize="off" rows={1}
          spellCheck={false} placeholder="play.example.org:25565" aria-invalid={!!input && !address}
          aria-describedby="join-address-hint" value={input} onChange={e => change(e.target.value)} />
      </label>
      <p id="join-address-hint" className={input && !address ? "join__error" : undefined}>
        {input && !address ? "请填有效域名、IPv4 或带方括号的 IPv6。不能用本机回环地址。端口范围为 1–65535。"
          : "若使用非默认端口，请在末尾加上冒号和对外端口。地址只用于生成邀请，关闭窗口后清空。"}</p>
      {address && (enabled ? <Preview key={edition + "|" + address} edition={edition} address={address} />
        : <p>请重新检查本机连接后再复制邀请。</p>)}
    </div>
  </details>;
}
