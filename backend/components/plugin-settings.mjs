import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { isMap, parseDocument } from 'yaml';
import { readPluginSettingsDefaults, readPluginSettingsDescriptor } from '../ai/plugin-settings-defaults.mjs';
import { readVerifiedComponent } from './install.mjs';
import { parsePluginSettings, patchPluginSettings, PluginSettingsError } from './plugin-settings-document.mjs';

export { PluginSettingsError } from './plugin-settings-document.mjs';
const FORMATS = ['config.yml', 'config.yaml', 'config.json'];
const SAFE_PLUGIN_NAME = /^[a-z0-9_][a-z0-9._-]{0,127}$/i;
const SAFE_JAR = /^[^/\\\x00-\x1f\x7f]{1,250}\.jar(?:\.disabled)?$/i;
const MAX_CONFIG = 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;

const fail = (status, code, message) => new PluginSettingsError(status, code, message);
const unavailable = () => fail(404, 'PLUGIN_SETTINGS_UNAVAILABLE', '选中的插件没有可确认的配置文件');
const pathUnsafe = () => fail(403, 'PLUGIN_SETTINGS_PATH_UNSAFE', '插件路径包含链接或不受支持的文件类型');
const conflict = () => fail(412, 'PRECONDITION_FAILED', '插件或配置已变化，请重新读取');

async function statOrMissing(path) {
  try { return await lstat(path); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function safePath(root, segments, directory = false) {
  let current = root;
  let info = await statOrMissing(current);
  if (!info?.isDirectory() || info.isSymbolicLink()) throw pathUnsafe();
  for (const [i, part] of segments.entries()) {
    current = join(current, part);
    info = await statOrMissing(current);
    if (!info) return null;
    if (info.isSymbolicLink()) throw pathUnsafe();
    if (i < segments.length - 1 || directory) {
      if (!info.isDirectory()) throw pathUnsafe();
    } else if (!info.isFile() || info.nlink !== 1) throw pathUnsafe();
  }
  return { path: current, info };
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function stopped(services, instance) {
  return instance.state === 'stopped' && services.processManager?.status(instance.id)?.running === false;
}

async function pluginContext(services, instanceId, componentId, { retainJar = false } = {}) {
  const instance = services.instanceService.getOrThrow(instanceId);
  const root = instance.isolation.rootDir;
  const index = await safePath(root, ['.mc-components', 'index.json']);
  if (!index) throw unavailable();
  let components;
  try {
    const bytes = await readVerifiedComponent(index.path, 4 * MAX_CONFIG);
    if (bytes.dev !== index.info.dev || bytes.ino !== index.info.ino) throw conflict();
    components = JSON.parse(bytes.buffer.toString('utf8')).components;
  } catch (error) {
    if (error instanceof PluginSettingsError) throw error;
    throw fail(409, 'PLUGIN_SETTINGS_INDEX_UNAVAILABLE', '插件安装记录无法安全读取');
  }
  const record = components && Object.hasOwn(components, componentId) ? components[componentId] : null;
  if (!record || record.id !== componentId || record.kind !== 'plugin') throw unavailable();
  const descriptor = record.descriptor;
  if (record.unverified !== false || descriptor?.format !== 'bukkit' || descriptor.kind !== 'plugin' ||
      typeof descriptor.name !== 'string' || !SAFE_PLUGIN_NAME.test(descriptor.name) || !SHA256.test(record.sha256)) {
    throw fail(409, 'PLUGIN_SETTINGS_UNTRUSTED', '插件安装记录缺少受信任的 Bukkit 描述或校验和');
  }
  const metadataFile = descriptor.metadataFile;
  if (metadataFile !== 'plugin.yml' && metadataFile !== 'paper-plugin.yml') {
    throw fail(409, 'PLUGIN_SETTINGS_UNTRUSTED', '插件没有已验证的 Bukkit 描述文件');
  }
  const jarName = typeof record.path === 'string' && record.path.startsWith('plugins/') ? record.path.slice(8) : '';
  if (!SAFE_JAR.test(jarName) || jarName.startsWith('.')) throw pathUnsafe();
  const jar = await safePath(root, ['plugins', jarName]);
  if (!jar || jar.info.size !== record.size) throw conflict();
  let jarBuffer;
  try {
    const verified = await readVerifiedComponent(jar.path);
    const latest = await safePath(root, ['plugins', jarName]);
    if (verified.sha256 !== record.sha256 || verified.dev !== jar.info.dev || verified.ino !== jar.info.ino ||
        !latest || !sameFile(jar.info, latest.info)) throw conflict();
    const metadata = await readPluginSettingsDescriptor({ jarBuffer: verified.buffer, file: metadataFile });
    const parsed = metadata === null ? null : parseDocument(metadata, { prettyErrors: false, strict: true, uniqueKeys: true });
    if (!parsed || parsed.errors.length || parsed.warnings.length || !isMap(parsed.contents) || parsed.get('name') !== descriptor.name) {
      throw fail(409, 'PLUGIN_SETTINGS_UNTRUSTED', '安装记录的插件名称与校验后的制品描述不一致');
    }
    if (retainJar) jarBuffer = verified.buffer;
  } catch (error) {
    if (error instanceof PluginSettingsError) throw error;
    throw conflict();
  }
  const duplicateFolder = Object.values(components).some((other) => other?.id !== componentId && other?.kind === 'plugin' &&
    typeof other.descriptor?.name === 'string' && other.descriptor.name.toLowerCase() === descriptor.name.toLowerCase());
  if (duplicateFolder) throw fail(409, 'PLUGIN_SETTINGS_AMBIGUOUS', '多个已安装插件使用相同配置目录');
  const folder = ['plugins', descriptor.name];
  const exists = await safePath(root, folder, true);
  const files = [];
  if (exists) {
    for (const name of FORMATS) {
      // With no specific file request, one unsafe leaf must not hide the other
      // safe files. A direct request always checks the leaf again.
      try {
        if (await safePath(root, [...folder, name])) files.push(name);
      } catch (error) {
        if (error.code !== 'PLUGIN_SETTINGS_PATH_UNSAFE') throw error;
      }
    }
  }
  return { instance, root, record, folder, files, jarBuffer };
}

function pluginEtag(context, file, snapshotEtag) {
  const { instance, record } = context;
  return `"plugin-settings-${createHash('sha256').update(JSON.stringify([instance.id, record.id, record.path, record.sha256, file, snapshotEtag])).digest('hex')}"`;
}

async function snapshotSettings(services, context, file) {
  if (!FORMATS.includes(file)) throw fail(400, 'PLUGIN_SETTINGS_FILE_INVALID', '请选择插件配置列表中的文件');
  const checked = await safePath(context.root, [...context.folder, file]);
  if (!checked) throw unavailable();
  if (checked.info.size > MAX_CONFIG) throw fail(413, 'PLUGIN_SETTINGS_TOO_LARGE', '插件配置超过 1 MiB');
  const relative = [...context.folder, file].join('/');
  const snap = services.configService.readEditableSnapshot(context.instance.id, relative);
  if (snap.instance.rootDir !== context.root || checked.path !== snap.file || !sameFile(checked.info, snap.original.stat)) throw conflict();
  return { snap, etag: pluginEtag(context, file, snap.original.etag) };
}

function describe(file, etag, fields) {
  return { file, format: file.split('.').at(-1), etag, fields: [...fields.values()].map((entry) => entry.field) };
}

export async function readPluginSettings({ services, instanceId, componentId, file, canOperate }) {
  const context = await pluginContext(services, instanceId, componentId);
  const selected = file ?? context.files[0];
  const capability = { canOperate: Boolean(canOperate) };
  const editable = capability.canOperate && stopped(services, context.instance);
  if (!selected) return { files: context.files, document: null, writable: false, ...capability };
  const { snap, etag } = await snapshotSettings(services, context, selected);
  try {
    const fields = parsePluginSettings(snap.source, selected, context.record.sha256);
    return { files: context.files, document: describe(selected, etag, fields), writable: editable, ...capability };
  } catch (error) {
    if (error.code !== 'PLUGIN_SETTINGS_UNREADABLE') throw error;
    return { files: context.files, document: { file: selected, format: selected.split('.').at(-1), etag, fields: [], readOnlyReason: error.message }, writable: false, ...capability };
  }
}

// Called within the same instance lock and journal gate as other component
// writes. Nothing outside the selected leaf is given to the config committer.
export async function writePluginSettings({ services, instanceId, componentId, file, ifMatch, changes, actor, requestId }) {
  const context = await pluginContext(services, instanceId, componentId);
  if (!stopped(services, context.instance)) throw fail(409, 'INSTANCE_MUST_BE_STOPPED', '停服后可修改插件配置');
  const { snap, etag } = await snapshotSettings(services, context, file);
  if (ifMatch !== etag) throw conflict();
  const fields = parsePluginSettings(snap.source, file, context.record.sha256);
  const updated = patchPluginSettings(snap.source, file, context.record.sha256, fields, changes);
  if (updated === snap.source) return { etag, restartRequired: false };
  const bytes = Buffer.from(updated);
  if (bytes.length > MAX_CONFIG) throw fail(413, 'PLUGIN_SETTINGS_TOO_LARGE', '插件配置超过 1 MiB');
  if (!stopped(services, services.instanceService.getOrThrow(instanceId))) throw fail(409, 'INSTANCE_MUST_BE_STOPPED', '停服后可修改插件配置');
  const result = services.configService.commitConfigFile(snap.instance, snap.relative, snap.file, bytes, snap.original, { actor, requestId });
  return { etag: pluginEtag(context, file, result.etag), restartRequired: result.restartRequired };
}

export async function pluginSettingsTranslationInput({ services, instanceId, componentId, file, ifMatch }) {
  const context = await pluginContext(services, instanceId, componentId, { retainJar: true });
  const { snap, etag } = await snapshotSettings(services, context, file);
  if (ifMatch !== undefined && ifMatch !== etag) throw conflict();
  const candidates = parsePluginSettings(snap.source, file, context.record.sha256);
  const defaults = await readPluginSettingsDefaults({ jarBuffer: context.jarBuffer, file });
  let bundled;
  if (defaults !== null) {
    try { bundled = parsePluginSettings(defaults, file, context.record.sha256); }
    catch (error) { if (error.code !== 'PLUGIN_SETTINGS_UNREADABLE') throw error; }
  }
  const fields = [];
  for (const { field, known } of candidates.values()) {
    if (field.sensitive || field.kind === 'unsupported') continue;
    if (known) {
      fields.push({ id: field.id, key: field.key, description: known.description });
    } else if (bundled?.get(field.id)?.field.kind === field.kind) {
      fields.push({ id: field.id, key: field.key });
    }
  }
  return { etag, fields };
}
