import { clientArchive } from './archive.js';
import { inventory } from './inventory.js';
import { matchFiles, PackIssue } from './modrinth.js';

export const issues = {
  VERSION: '请先在实例中确认准确的 Minecraft 版本。',
  LOADER: '请安装与服务端匹配的加载器并核对具体版本。若原包与已装版本冲突，请从正确版本重新导入。',
  CORE: '核心文件与安装记录不一致，请在核心安装页核验并重新安装。',
  ORIGINAL: '需要原始整合包来核对客户端清单。请恢复原下载缓存或在导入收件箱放回同名原包。',
  SOURCE: '有模组缺少可信的 Modrinth 来源。请在组件页用对应的公开版本替换手工文件，或向整合包作者索取客户端。',
  SIDE: '客户端和服务端的兼容性无法确认。请核对原包标记与组件版本，或联系作者。',
  HASH: '模组内容与公开版本的校验值不符。请从可信来源重新安装该版本。',
  CHANGED: '文件已变更或缺失。请核对启用的组件和导入记录，等安装完成后重新检查。',
  DUPLICATE: '同一项目有多份文件。请在组件页保留一个匹配版本。',
  DEPENDENCY: '客户端缺少必需依赖或版本不匹配。请按项目依赖补齐组件，或导入包含客户端依赖的原包。',
  CONFLICT: '有互不兼容的模组。请在组件页调整版本或移除冲突项。',
  LICENSE: '有模组的授权或文件类型无法确认。请向作者索取客户端安装方案。',
  METADATA: '公开版本与游戏版本或加载器不匹配，或项目已不可用。请在组件页选择兼容的公开版本。',
  NETWORK: '暂时无法核对 Modrinth 的公开记录。请检查网络后重试。',
  LIMIT: '文件大小或数量超出检查范围。请核对空文件、重复组件，或使用作者提供的客户端包。',
  UNSAFE: '发现无法安全核验的文件或目录。请检查模组目录中的链接和嵌套目录。',
  UNVERIFIED: '无法完整核验实例文件，请在组件页检查安装和导入记录后重试。',
  BUSY: '已有检查正在进行，请稍后重试。',
};

export async function buildClientPack(options) {
  const state = await inventory(options);
  const { core, dependencies, candidates, imported, configuredOnly } = state;
  const { files, mods, excluded, exclusions } = await matchFiles(candidates, dependencies.minecraft, core,
    options.signal, options.lookup, options.referenceVersions);
  const { versionId, archive } = clientArchive(dependencies, files);
  await state.recheck();
  return {
    preview: { ready: true, dependencies, versionId, configuredOnly, imported, mods, excluded, exclusions,
      ...(options.referenceVersions !== undefined && { referenceMatches: candidates.filter(item => item.reference).length }),
      downloadBytes: files.reduce((sum, file) => sum + file.fileSize, 0) },
    archive,
  };
}

export function createClientPacks({ services, dataDir, lookup }) {
  const active = new Set();
  async function withSlot(instanceId, run) {
    if (active.has(instanceId) || active.size >= 3) throw new PackIssue('BUSY');
    active.add(instanceId);
    try { return await run(); }
    finally { active.delete(instanceId); }
  }
  const prepare = async (instanceId, disconnected, referenceVersions) => {
    let signal;
    try {
      return await withSlot(instanceId, () => {
        signal = AbortSignal.any([disconnected, AbortSignal.timeout(45_000)]);
        return buildClientPack({ instanceId, services, dataDir, signal, lookup, referenceVersions });
      });
    } catch (error) {
      const code = signal?.aborted ? 'NETWORK' : error instanceof PackIssue && Object.hasOwn(issues, error.message)
        ? error.message : 'UNVERIFIED';
      let message = issues[code];
      if (error instanceof PackIssue && code === error.message) {
        if (error.publicTitle) message = '「' + error.publicTitle + '」' + (error.explanation ?? '') + message;
        else if (error.explanation) message = error.explanation;
      }
      return { preview: { ready: false, code, message } };
    }
  };
  // Discovery must share exclusion and the three global slots with exports
  // and shares, without ever entering their public-ID lookup path.
  return Object.assign(prepare, { withSlot });
}
