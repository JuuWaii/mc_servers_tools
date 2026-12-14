import { useRef, useState } from "react";
import type { ExitDiagnosis } from "../../api/types";
import { IconAlert } from "../../components/icons";
import { Button } from "../../components/primitives";
import "./exit-advice.css";

const labels = {
  properties: "查看端口设置", memory: "查看内存设置", java: "查看 Java 绑定",
  components: "核对组件", core: "查看核心安装", prepare: "查看开服准备", disk: "查看磁盘剩余空间",
};
type Target = keyof typeof labels;
type Hint = { reason: string; next: string; steps: string[]; target?: Target };
type Props = {
  diagnosis?: ExitDiagnosis;
  targets: Partial<Record<Target, () => void>>;
  logs?: (seq: number | null) => void;
};

const hints: Record<ExitDiagnosis["code"], Hint> = {
  port: {
    reason: "可能无法绑定游戏端口", next: "先核对端口是否已被其他实例或程序占用。", target: "properties",
    steps: [
      "对照正在运行的实例，确认监听地址属于本机，端口没有冲突。",
      "如需更换端口，请先确认新端口可用，再同步更新玩家的连接信息。",
    ],
  },
  heap: {
    reason: "Java 堆内存可能不足", next: "对照建议内存和实际负载，检查最近新增的模组。", target: "memory",
    steps: [
      "检查是否在加载特定世界、区块或模组后出现异常。",
      "核对最大堆与宿主机可用内存，为系统、堆外内存和其他实例留出余量。",
    ],
  },
  "native-memory": {
    reason: "系统可能无法为 Java 分配内存", next: "检查宿主机的内存压力和其他实例的占用。", target: "memory",
    steps: [
      "核对同时运行的实例和其他程序是否占用了过多内存。",
      "Java 在堆外也需要内存。核对初始堆和最大堆，避免把可用内存全部分给堆。",
    ],
  },
  "java-version": {
    reason: "Java 版本可能不兼容", next: "核对实例绑定的 Java 与游戏、加载器和模组的版本要求。", target: "java",
    steps: [
      "查看当前实例绑定的 Java 主版本，勿仅根据系统默认版本判断。",
      "对照核心和模组作者的说明，确认它们支持同一 Java 版本。",
    ],
  },
  "mod-conflict": {
    reason: "模组依赖可能缺失或冲突", next: "优先检查最近变更的模组及其前置依赖。", target: "components",
    steps: [
      "核对游戏版本、加载器和服务端支持情况，检查是否同时装了同一模组的多个版本。",
      "先备份存档与配置，再在独立副本中逐项验证最近的变更。",
    ],
  },
  "world-lock": {
    reason: "世界可能仍被占用", next: "先确认是否有其他进程或维护任务正在使用这个世界。",
    steps: [
      "检查是否有其他实例指向同一世界，或上一次保存、恢复仍未结束。",
      "等待占用方正常退出或任务完成。不要手动删除锁文件，无法确认时请联系管理员。",
    ],
  },
  eula: {
    reason: "使用协议可能尚未确认", next: "请服主核对当前实例的 Minecraft 使用协议状态。", target: "prepare",
    steps: [
      "在运行实例的 Mac 上打开方屿，查看开服准备中的协议状态。",
      "请服主本人阅读协议，仅在同意后确认。若已有记录，请管理员核对该实例的读取权限。",
    ],
  },
  "storage-full": {
    reason: "存储空间可能不足", next: "检查实例所在磁盘的剩余空间和账户配额。", target: "disk",
    steps: [
      "核对世界所在位置和备份目标是否都有足够的可写空间。",
      "先保护现有世界和备份，再由管理员整理无关文件。空间恢复后核实上次保存是否完整。",
    ],
  },
  permission: {
    reason: "可能没有所需的文件访问权限", next: "请管理员核对运行账户对相关文件的访问权限。",
    steps: [
      "检查数据所在磁盘是否只读，文件是否由其他账户创建或正在使用。",
      "请管理员按实际需要核对访问权限，避免放宽整个目录的权限。",
    ],
  },
  "fabric-download-timeout": {
    reason: "Fabric 下载原版服务端时超时", next: "可进入停服维护，用方屿预下载原版服务端，再确认启动。",
    steps: [
      "先检查服务器的网络连接。进入停服维护后，展开「加速 Fabric 首次启动」，检查 Mojang 的文件和版本。",
      "确认预下载，在下载中心查看进度。校验完成后重新启动，Fabric 可能还需联网获取依赖库。",
    ],
  },
  "invalid-jar": {
    reason: "Java 可能无法打开服务端文件", next: "先核对核心的来源、版本和文件完整性。", target: "core",
    steps: [
      "确认启动所需的文件仍可读取，并与所选核心的版本一致。",
      "对照可信来源的校验信息。若确需重新获取，请先备份存档和配置。",
    ],
  },
  unknown: {
    reason: "暂时无法判断原因", next: "请核对退出前的日志和最近一次成功启动后的变更。",
    steps: [
      "先找退出前最早出现的异常，再结合附近日志判断。退出码本身无法说明原因。",
      "核对近期的核心、Java、模组和配置变更。没有日志访问权限时，请管理员协助查看。",
    ],
  },
};

// Rebuild a closed set of fields. In particular, no state reason, arbitrary
// backend message, instance data or log text can reach the clipboard.
function readDiagnosis(value: ExitDiagnosis | undefined): ExitDiagnosis | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { code, exitedAtMs, seq, scanned, partial } = value;
  if (typeof code !== "string" || !Object.hasOwn(hints, code) || typeof partial !== "boolean" ||
      !Number.isSafeInteger(exitedAtMs) || exitedAtMs <= 0 || exitedAtMs > 8.64e15 ||
      !Number.isSafeInteger(scanned) || scanned < 0) return null;
  if (code === "unknown" ? seq !== null : !scanned || seq === null || !Number.isSafeInteger(seq) || seq < 1) return null;
  return { code, exitedAtMs, seq, scanned, partial };
}

const clock = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});

function evidence(info: ExitDiagnosis) {
  const range = info.scanned ? "本轮检查了 " + info.scanned + " 行" : "没有可检查的日志行";
  const line = info.seq === null ? "" : " · 线索对应控制台第 " + info.seq + " 行";
  return "退出时间（本机）" + clock.format(info.exitedAtMs) + " · " + range + line;
}

function limits(info: ExitDiagnosis) {
  return (info.partial ? "记录可能截断或仅保留尾部。" : "") +
    (info.scanned ? "仅依据上次进程保留的日志，无法据此确定退出原因。" : "退出码本身无法说明原因。");
}

const noLogs: Hint = {
  reason: "没有可供排查的日志", next: "请先核对最近一次成功启动后的变更，再请管理员协助检查。",
  steps: [
    "核对近期的核心、Java、模组和配置变更，确认是否有遗漏的依赖。",
    "请管理员确认日志是否可用。若再次出现异常，请在重启前查看退出时的记录。",
  ],
};

export function ExitAdvice({ diagnosis, logs, targets }: Props) {
  const info = readDiagnosis(diagnosis);
  if (!info) return <div className="instance-line instance-interrupted" role="status">
    <strong>上次进程异常退出</strong>
    {logs && <Button onClick={() => logs(null)}>查看启动日志</Button>}
  </div>;
  const hint = info.scanned ? hints[info.code] : noLogs;
  const target = hint.target;
  const jump = target && targets[target];
  const showLogs = logs && (() => logs(info.seq));
  const primary = target && jump ? { name: labels[target], run: jump } : undefined;
  const logAction = showLogs && { name: "查看启动日志", run: showLogs };
  return <Report key={[info.exitedAtMs, info.code, info.scanned, info.seq, info.partial].join("-")}
    info={info} hint={hint} action={primary ?? logAction} logs={primary ? showLogs : undefined} />;
}

function Report({ info, hint, action, logs }: {
  info: ExitDiagnosis; hint: Hint; action?: { name: string; run: () => void }; logs?: () => void;
}) {
  const [copy, setCopy] = useState<"busy" | "done" | "manual">();
  const pending = useRef(false);
  const summary = ["方屿 · 上次进程异常退出", hint.reason, hint.next, ...hint.steps, evidence(info), limits(info)].join("\n");
  async function share() {
    if (pending.current) return;
    pending.current = true;
    setCopy("busy");
    try {
      await navigator.clipboard.writeText(summary);
      setCopy("done");
    } catch {
      setCopy("manual");
    } finally {
      pending.current = false;
    }
  }

  return <section className="exit-advice" aria-label="异常退出排查">
    <div className="exit-advice__top">
      <div role="status" className="exit-advice__clue">
        <IconAlert size={18} />
        <div>
          <h2>上次进程异常退出 <span>{hint.reason}</span></h2>
          <p>{hint.next}</p>
        </div>
      </div>
      {action && <Button onClick={action.run}>{action.name}</Button>}
    </div>
    <div className="exit-advice__tools">
      <details>
        <summary>排查步骤与依据</summary>
        <ol>{hint.steps.map(step => <li key={step}>{step}</li>)}</ol>
        <p className="exit-advice__facts">{evidence(info)}</p>
        <p>{limits(info)}</p>
        {logs && <Button onClick={logs}>查看启动日志</Button>}
      </details>
      <button type="button" className="linkish" disabled={copy === "busy"} onClick={() => void share()}>复制排查摘要</button>
    </div>
    {copy === "done" && <p role="status">已复制排查摘要，不含原始日志或实例信息。</p>}
    {copy === "manual" && <label><span role="status">剪贴板不可用，请手动复制排查摘要</span>
      <textarea className="field__input" rows={6} readOnly value={summary} onFocus={event => event.target.select()} />
    </label>}
  </section>;
}
