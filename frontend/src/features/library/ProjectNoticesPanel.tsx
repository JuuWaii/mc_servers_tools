import { useState } from "react";
import { useAsync } from "../../app/hooks";
import { ErrorState, Spinner } from "../../components/primitives";

const licensesUrl = "/app/LICENSES.txt";

export function ProjectNoticesPanel() {
  const [expanded, setExpanded] = useState(false);
  const [licenses, retry] = useAsync(async () => {
    if (!expanded) return null;
    const response = await fetch(licensesUrl);
    if (!response.ok) throw new Error("当前构建的许可证文本不可用。");
    return response.text();
  }, [expanded]);

  return (
    <div className="form">
      <section aria-labelledby="notices-project-title" className="form">
        <h2 id="notices-project-title" className="section-title">项目许可</h2>
        <p>此版本的 MC-001 仓库没有单独的项目许可文件。</p>
      </section>

      <section aria-labelledby="notices-distributed-title" className="form">
        <h2 id="notices-distributed-title" className="section-title">随应用分发的声明与许可</h2>
        <p>桌面包中的 NOTICE 记录构建随附的 Node.js 来源、校验值和第三方依赖。可在 macOS 的「显示包内容」中找到原始文件。</p>
        <dl className="facts-grid">
          <div className="fact"><dt>发行声明</dt><dd><code>Contents/Resources/NOTICE</code></dd></div>
          <div className="fact"><dt>Node.js 与其随附组件</dt><dd><code>Contents/Resources/runtime/LICENSE-node</code></dd></div>
          <div className="fact"><dt>Web 界面与服务端依赖</dt><dd><code>Contents/Resources/licenses/</code></dd></div>
        </dl>
        <p>许可证文本由构建生成，网页构建包含 Web 界面依赖。桌面打包会追加该包的 NOTICE、Node.js 和服务端依赖许可。</p>
        <a href={licensesUrl} download="LICENSES.txt">下载第三方许可文本（LICENSES.txt）</a>
        <div>
          <button type="button" className="btn btn--secondary" aria-expanded={expanded} aria-controls="notices-license-text"
            onClick={() => setExpanded(value => !value)}>
            {expanded ? "收起第三方许可文本" : "在此页阅读第三方许可文本"}
          </button>
          <div id="notices-license-text" hidden={!expanded}>
            {expanded && licenses.status === "loading" ? <Spinner label="正在读取许可证文本" /> : null}
            {expanded && licenses.status === "error" ? <ErrorState error={licenses.error} onRetry={retry} compact /> : null}
            {expanded && licenses.status === "success" && licenses.data ? (
              <pre className="mono binding-card" tabIndex={0} role="region" aria-label="第三方许可文本"
                style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "22rem", overflow: "auto" }}>
                {licenses.data}
              </pre>
            ) : null}
          </div>
        </div>
      </section>

      <section aria-labelledby="notices-components-title" className="form">
        <h2 id="notices-components-title" className="section-title">按需下载或导入的组件</h2>
        <p>按需安装的 Java、服务端核心、加载器、插件、模组、数据包和整合包各有发布者许可。具体许可可在分发方的项目页面或该组件的安装计划中查看。</p>
        <p><a href="https://modrinth.com/legal/terms/" target="_blank" rel="noreferrer">Modrinth 平台使用条款</a></p>
      </section>

      <section aria-labelledby="notices-minecraft-title" className="form">
        <h2 id="notices-minecraft-title" className="section-title">Minecraft Java 版服务端协议</h2>
        <p>阅读 Minecraft 官方 EULA 后，在要启动的实例中打开「启动（本机）」检查，按其中的本机确认步骤处理该实例的协议。</p>
        <p><a href="https://www.minecraft.net/en-us/eula" target="_blank" rel="noreferrer">阅读 Minecraft 官方 EULA</a></p>
      </section>
    </div>
  );
}
