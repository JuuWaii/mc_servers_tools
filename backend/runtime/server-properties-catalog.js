// Java Edition and Paper settings. Only changed values are validated, so older
// files and settings supplied by mods can be opened without migration.
import { DEFAULT_ONLINE_MODE } from './managed-server-properties.js';

const text = label => ({ label, type: 'text' });
const multiline = label => ({ label, type: 'multiline' });
const bool = label => ({ label, type: 'boolean' });
const number = (label, min, max) => ({ label, type: 'integer', min, max });
const choice = (label, options, custom = false) => ({
  label, type: 'enum', options: Object.entries(options).map(([value, label]) => ({ value, label })), custom,
});
const INT_MIN = -2147483648;
const INT_MAX = 2147483647;

const SERVER_PROPERTIES_CATALOG = {
  'accept-transfers': bool('接收跨服转移'),
  'allow-flight': bool('允许飞行'),
  'allow-nether': bool('允许进入下界'),
  'broadcast-console-to-ops': bool('向管理员广播控制台输出'),
  'broadcast-rcon-to-ops': bool('向管理员广播 RCON 输出'),
  'bug-report-link': text('问题反馈链接'),
  'chat-spam-threshold-seconds': number('聊天刷屏阈值', 0, INT_MAX),
  'command-spam-threshold-seconds': number('命令刷屏阈值', 0, INT_MAX),
  debug: bool('调试模式'),
  difficulty: choice('游戏难度', { peaceful: '和平', easy: '简单', normal: '普通', hard: '困难' }),
  'enable-code-of-conduct': bool('显示服务器行为准则'),
  'enable-command-block': bool('启用命令方块'),
  'enable-jmx-monitoring': bool('启用 JMX 监控'),
  'enable-query': bool('启用查询协议'),
  'enable-rcon': bool('启用 RCON'),
  'enable-status': bool('启用服务器列表状态'),
  'enforce-secure-profile': bool('要求安全玩家档案'),
  'enforce-whitelist': bool('强制执行白名单'),
  'entity-broadcast-range-percentage': number('实体广播范围（%）', 10, 1000),
  'force-gamemode': bool('强制默认游戏模式'),
  'function-permission-level': number('函数权限等级', 1, 4),
  gamemode: choice('默认游戏模式', { survival: '生存', creative: '创造', adventure: '冒险', spectator: '旁观' }),
  'generate-structures': bool('生成建筑结构'),
  'generator-settings': multiline('世界生成器设置'),
  hardcore: bool('极限模式'),
  'hide-online-players': bool('隐藏在线玩家列表'),
  'initial-disabled-packs': text('初始禁用的数据包'),
  'initial-enabled-packs': text('初始启用的数据包'),
  'level-name': text('世界目录名'),
  'level-seed': text('世界种子'),
  'level-type': choice('世界生成类型', {
    'minecraft:normal': '默认', 'minecraft:flat': '超平坦', 'minecraft:large_biomes': '巨型生物群系',
    'minecraft:amplified': '放大化', 'minecraft:single_biome_surface': '单一生物群系',
    DEFAULT: '旧版默认', FLAT: '旧版超平坦', LARGEBIOMES: '旧版巨型生物群系', AMPLIFIED: '旧版放大化',
  }, true),
  'log-ips': bool('记录玩家 IP'),
  'management-server-enabled': bool('启用游戏管理协议'),
  'management-server-host': text('游戏管理协议监听地址'),
  'management-server-port': number('游戏管理协议端口', 0, 65535),
  'management-server-secret': text('游戏管理协议密钥'),
  'management-server-tls-enabled': bool('游戏管理协议使用 TLS'),
  'management-server-tls-keystore': text('游戏管理协议密钥库'),
  'management-server-tls-keystore-password': text('游戏管理协议密钥库密码'),
  'max-build-height': number('最大建造高度', 1, INT_MAX),
  'max-chained-neighbor-updates': number('最大连续方块更新', INT_MIN, INT_MAX),
  'max-players': number('最大玩家数', 0, INT_MAX),
  'max-tick-time': number('单刻超时（毫秒）', -1, Number.MAX_SAFE_INTEGER),
  'max-world-size': number('世界生成最大半径（方块）', 1, 29999984),
  motd: text('服务器公告'),
  'network-compression-threshold': number('网络压缩阈值（字节）', INT_MIN, INT_MAX),
  'online-mode': { ...bool('验证 Minecraft 玩家账号'), defaultValue: DEFAULT_ONLINE_MODE },
  'op-permission-level': number('管理员权限等级', 0, 4),
  'pause-when-empty-seconds': number('无人时暂停等待（秒）', -1, INT_MAX),
  'player-idle-timeout': number('玩家挂机踢出时间（分钟）', 0, INT_MAX),
  'prevent-proxy-connections': bool('限制代理连接'),
  pvp: bool('允许玩家对战'),
  'query.port': number('查询协议端口', 1, 65535),
  'rate-limit': number('连接数据包速率限制', 0, INT_MAX),
  'rcon.password': text('RCON 密码'),
  'rcon.port': number('RCON 端口', 1, 65535),
  'region-file-compression': choice('区块文件压缩方式', { deflate: 'Deflate', lz4: 'LZ4', none: '关闭', gzip: 'Gzip（Paper）' }),
  'require-resource-pack': bool('要求下载服务器资源包'),
  'resource-pack': text('服务器资源包网址'),
  'resource-pack-hash': text('旧版资源包校验值'),
  'resource-pack-id': text('资源包 UUID'),
  'resource-pack-prompt': multiline('资源包下载提示'),
  'resource-pack-sha1': text('资源包 SHA-1'),
  'server-ip': text('服务器监听地址'),
  'server-port': number('游戏监听端口', 1, 65535),
  'simulation-distance': number('模拟距离（区块）', 3, 32),
  'snooper-enabled': bool('启用旧版匿名诊断'),
  'spawn-animals': bool('生成动物'),
  'spawn-monsters': bool('生成怪物'),
  'spawn-npcs': bool('生成村民'),
  'spawn-protection': number('出生点保护半径（方块）', 0, INT_MAX),
  'status-heartbeat-interval': number('状态心跳间隔', 0, INT_MAX),
  'sync-chunk-writes': bool('同步写入区块'),
  'text-filtering-config': text('文本过滤配置'),
  'text-filtering-version': choice('文本过滤版本', { 0: '版本 0', 1: '版本 1' }),
  'use-native-transport': bool('使用原生网络传输'),
  'view-distance': number('视距（区块）', 3, 32),
  'white-list': bool('启用白名单'),
  'world-container': text('世界所在目录'),
};

const LEGACY_SERVER_PROPERTIES_CATALOG = {
  ...SERVER_PROPERTIES_CATALOG,
  difficulty: choice('游戏难度', { 0: '和平', 1: '简单', 2: '普通', 3: '困难' }),
  gamemode: choice('默认游戏模式', { 0: '生存', 1: '创造', 2: '冒险', 3: '旁观' }),
};

export function serverPropertiesCatalog(mcVersion) {
  const legacy = /^1\.(?:[0-9]|1[0-2])(?:\.|$)/.test(mcVersion);
  return legacy ? LEGACY_SERVER_PROPERTIES_CATALOG : SERVER_PROPERTIES_CATALOG;
}
