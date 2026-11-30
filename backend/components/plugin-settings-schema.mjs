// LuckPerms Bukkit 5.5.53, Modrinth MBSY8toc. Types and choices checked against
// config.yml in the shipped luckperms-bukkit.jarinjar. Descriptions are summaries.
const LUCKPERMS = 'fc8d4eccbf11c1e844af4527f018bbfde90c1866a9aba1bf880173a8e644cd59';
const luckPerms = new Map(Object.entries({
  server: { kind: 'text', label: '服务器权限上下文', description: 'Sets the server context used for server-specific permissions.' },
  'sync-minutes': { kind: 'number', label: '同步间隔（分钟）', description: 'Sets how often storage is refreshed. Use -1 to disable periodic sync.', min: -1, max: 2147483647 },
  'log-notify': { kind: 'boolean', label: '权限变更通知', description: 'Sends permission-change notifications to users with the appropriate permission.' },
  'include-global': { kind: 'boolean', label: '应用全局权限', description: 'Includes global permissions when calculating permissions on this server.' },
  'watch-files': { kind: 'boolean', label: '监视存储文件', description: 'Watches supported file-based storage for changes.' },
  'temporary-add-behaviour': { kind: 'enum', label: '重复临时权限处理', description: 'Controls how repeat additions of a temporary permission set its expiry.', options: ['deny', 'accumulate', 'replace'] },
  'primary-group-calculation': { kind: 'enum', label: '主组计算方式', description: 'Selects the strategy used to calculate a user’s primary group.', options: ['stored', 'parents-by-weight', 'all-parents-by-weight'] },
}));

export function knownPluginSetting(sha256, file, segments) {
  if (sha256 !== LUCKPERMS || file !== 'config.yml' || segments.length !== 1) return undefined;
  return luckPerms.get(segments[0]);
}
