import { createHash } from 'node:crypto';
import { ERRORS } from '../../core/errors.js';
import { storedArchive } from './archive.js';

const loaders = { 'fabric-loader': 'Fabric Loader', forge: 'Forge', neoforge: 'NeoForge' };
const changed = () => ERRORS.CONFLICT('客户端包信息无法核对，请重新检查。', { code: 'CHANGED' });

// Only the already reviewed archive, numeric versions and aggregate counts
// cross the boundary. Never interpolate instance names or upstream mod text.
export function playerKit(preview, archive, checker, downloader) {
  const { versionId, dependencies, mods } = preview;
  if (!preview.ready || typeof versionId !== 'string' || !/^[0-9a-f]{64}$/.test(versionId) ||
      !Buffer.isBuffer(archive) || !archive.length || !Buffer.isBuffer(checker) || !checker.length ||
      (downloader !== undefined && (!Buffer.isBuffer(downloader) || !downloader.length)) ||
      !dependencies || typeof dependencies.minecraft !== 'string' ||
      !/^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?$/.test(dependencies.minecraft) ||
      !Array.isArray(mods) || mods.length > 512) throw changed();
  const keys = Object.keys(dependencies).filter(key => key !== 'minecraft');
  let loader = '使用原版客户端，无需安装模组加载器';
  if (keys.length) {
    const key = keys[0];
    const version = dependencies[key];
    if (keys.length !== 1 || !Object.hasOwn(loaders, key) || typeof version !== 'string' ||
        !/^\d{1,4}(?:\.\d{1,5}){1,4}(?:-(?:alpha|beta|rc)\d*)?$/.test(version) || version.length > 40) throw changed();
    loader = '加载器 ' + loaders[key] + ' ' + version;
  }
  if (mods.some(mod => !['required', 'optional'].includes(mod.client))) throw changed();
  const required = mods.filter(mod => mod.client === 'required').length;
  const name = 'BlockIsle-client-' + versionId.slice(0, 12) + '.mrpack';
  const readme = [
    '方屿 BlockIsle · 玩家安装指南',
    '',
    'Minecraft Java 版 ' + dependencies.minecraft + ' · ' + loader,
    '必需模组 ' + required + ' 个，可选模组 ' + (mods.length - required) + ' 个。',
    '',
    '1. 先向服主确认来源，再解压整个 ZIP。用 SHA-256 校验工具逐项比对 SHA256SUMS 中的文件摘要。校验一致只能说明文件与清单相符，不能证明来源可信。',
    '2. 从启动器官网下载支持 .mrpack 的版本，用拥有 Minecraft Java 版的正版账号登录。新建游戏实例，导入解压得到的 ' + name + '。',
    '3. 启动器会按清单联网下载所需文件。核对游戏版本和加载器，保留必需模组，可选模组按需安装。',
    '4. 如需核对模组，用浏览器打开 BlockIsle-Check.html，选择本套件 ZIP 或解压出的 .mrpack，再选择游戏实例的 mods 文件夹。只核对顶层 .jar 文件，也可以手动多选。核对在本机完成。',
    ...(downloader ? [
      '5. 若仍缺少模组，可用浏览器打开 BlockIsle-Mods.html，选择本套件 ZIP 或解压出的 .mrpack，再选择当前 mods 文件夹。请先核对来源，只勾选需要的模组。点击下载后，浏览器才会连接 Modrinth 官方 CDN 获取文件。',
      '6. 保存模组 ZIP，退出游戏后将其中的 .jar 文件放入对应实例的 mods 文件夹。先备份原有文件，避免同时保留同一模组的多个版本。再用 BlockIsle-Check.html 离线核对。',
    ] : []),
    (downloader ? '7' : '5') + '. 启动游戏，在多人游戏中加入服务器。连接地址请另向服主索取。',
    '',
  ].join('\n');
  const entries = [['README.txt', Buffer.from(readme)], [name, archive], ['BlockIsle-Check.html', checker]];
  if (downloader) entries.push(['BlockIsle-Mods.html', downloader]);
  const checksums = entries.map(([file, data]) => createHash('sha256').update(data).digest('hex') + '  ' + file + '\n');
  entries.push(['SHA256SUMS', Buffer.from(checksums.join(''))]);
  return storedArchive(entries, 8 * 1024 ** 2);
}
