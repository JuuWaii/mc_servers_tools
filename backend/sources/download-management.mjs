import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { ApiError, ERRORS } from "../core/errors.js";
import { isUuid } from "../core/ids.js";
import { isValidInboxName } from "../imports/inbox.mjs";
import { validCoreReceiptPath } from "../runtime/managed-loader-spec.js";
import { instanceDownloadRecords, readDownloadMetadata } from "./download-records.mjs";

const SHA = /^[a-f0-9]{64}$/;
const ID = /^[a-z0-9._:@+-]{1,224}$/i;
const safeName = value => typeof value === "string" && path.basename(value) === value &&
  value !== "." && value !== ".." && !/[\\\u0000-\u001f\u007f]/u.test(value);
const missing = () => new ApiError("DOWNLOAD_RESOURCE_NOT_FOUND", "资源不存在或记录已经变化。", { status: 404 });
const blocked = message => new ApiError("DOWNLOAD_RESOURCE_PROTECTED", message, { status: 409 });
const unscoped = session => session.instanceIds === null && session.scopes.includes("admin");

function reference(input) {
  const { kind, id, instanceId } = input ?? {};
  if (!["runtime", "core-cache", "core", "component", "archive", "installer", "imported-mod", "inbox-file"].includes(kind) || typeof id !== "string" ||
      !(["core-cache", "archive", "installer"].includes(kind) ? SHA.test(id)
        : kind === "core" ? isUuid(id) : kind === "inbox-file" ? isValidInboxName(id) : ID.test(id)) ||
      (["component", "archive", "installer", "imported-mod"].includes(kind) ? !isUuid(instanceId) : instanceId != null)) {
    throw ERRORS.BAD_REQUEST("请选择有效的文件记录。");
  }
  return { kind, id, instanceId: kind === "core" ? id : instanceId ?? null };
}

function checkedFile(file, { size, immutable = false } = {}) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.nlink !== 1 || fs.realpathSync(file) !== file ||
        (size != null && st.size !== size) || (immutable && (st.mode & 0o222))) return null;
    return st;
  } catch { return null; }
}

function fileRevision(file, stat) {
  return createHash("sha256").update(JSON.stringify([file, stat.dev, stat.ino, stat.size, stat.ctimeMs])).digest("hex");
}

export function createDownloadManagement({ dataDir, db, instances, runtimes, coreReceipts, audit, operations }) {
  const base = fs.realpathSync(dataDir);
  const cacheRoot = path.join(base, "cache", "artifacts");
  const notes = db.prepare("SELECT title,note,revision FROM download_resource_note WHERE resource_key = ?");
  const update = db.prepare(`INSERT INTO download_resource_note (resource_key,title,note,revision) VALUES (?,?,?,?)
    ON CONFLICT(resource_key) DO UPDATE SET title=excluded.title,note=excluded.note,revision=excluded.revision`);
  const pending = db.prepare(`SELECT 1 FROM instance_migration_txn WHERE artifact_sha256 = ?
    AND phase NOT IN ('receipt_committed','rolled_back','failed') LIMIT 1`);

  function protection(sha256) {
    if (operations.hasUnsettledWork()) return "有任务正在使用共享资源，请等任务结束后重试。";
    if (pending.get(sha256)) return "此缓存被未完成的迁移引用。请先完成迁移或恢复。";
    return null;
  }

  function cached(sha256, size, expectedSource) {
    const file = path.join(cacheRoot, sha256, "blob");
    const st = checkedFile(file, { size, immutable: true });
    if (!st) return null;
    if (expectedSource) {
      const metadata = path.join(cacheRoot, sha256, "meta.json");
      const metaStat = checkedFile(metadata, { immutable: true });
      if (!metaStat || metaStat.size > 8192) return null;
      try {
        const meta = JSON.parse(fs.readFileSync(metadata, "utf8"));
        if (meta.sha256 !== sha256 || meta.size !== size) return null;
        const matches = expectedSource.archive
          ? (meta.source === "modrinth" && /^[a-f0-9]{128}$/.test(meta.upstreamHashes?.sha512 ?? "")) ||
            (meta.source === "custom" && meta.upstreamHashes?.sha256 === sha256)
          : meta.source === expectedSource.source && meta.upstreamHashes?.sha1 === expectedSource.sha1;
        if (!matches) return null;
      } catch { return null; }
    }
    return { file, fileRevision: fileRevision(file, st), sha256 };
  }

  async function resolve(input, session) {
    const ref = reference(input);
    if (!session?.scopes?.includes("read")) throw ERRORS.FORBIDDEN();
    const { kind, id, instanceId } = ref;
    let instance;
    let root;
    if (instanceId) {
      if (session.instanceIds !== null && !session.instanceIds?.includes(instanceId)) throw missing();
      instance = instances.get(instanceId);
      if (!instance || instance.deletedAtMs) throw missing();
      root = path.join(base, "instances", instanceId);
      if (instance.rootDir !== root) throw missing();
    } else if (!unscoped(session)) throw ERRORS.FORBIDDEN();
    if (kind === "inbox-file") {
      const file = path.join(base, "imports", id);
      const st = checkedFile(file);
      if (!st) throw missing();
      return { key: `inbox:${fileRevision(file, st)}`, instanceId, name: id, owner: "用户所有的导入源文件",
        location: `导入收件箱 / ${id}`, file, readOnly: true };
    }
    if (kind === "runtime") {
      const runtime = runtimes.get(id);
      if (!runtime) throw missing();
      const managed = runtime.kind === "managed";
      const file = path.join(base, "runtimes", id, "bin", "java");
      const present = managed && runtime.state === "active" && runtime.realPath === file && checkedFile(file);
      return { key: `runtime:${id}`, instanceId, name: `${runtime.vendor} ${runtime.version}`,
        owner: managed ? "Java 全局库" : runtime.kind === "user" ? "用户所有的 Java" : "系统 Java",
        location: managed ? "Java 全局库 / bin / java" : "由运行时所有者管理",
        ...(present ? { file } : {}) };
    }
    if (kind === "core-cache") {
      const { readCoreLibraryEntry } = await import("./core-library.mjs");
      const record = await readCoreLibraryEntry(cacheRoot, id);
      if (!record) throw missing();
      const object = cached(record.sha256, record.size);
      return { key: `cache:${record.sha256}`, instanceId, name: record.fileName,
        owner: "共享核心缓存", location: "资源库 / 服务端核心与版本 / 已下载核心", ...object };
    }
    if (kind === "core") {
      const receipt = coreReceipts.getActive(instanceId);
      if (!receipt || !validCoreReceiptPath(receipt.provider, receipt.artifactPathRelative)) throw missing();
      const file = path.join(root, receipt.artifactPathRelative);
      return { key: `core:${instanceId}:${receipt.id}`, instanceId, name: path.basename(file), owner: "实例核心",
        location: receipt.artifactPathRelative, ...(checkedFile(file, { size: receipt.artifactSize }) ? { file } : {}) };
    }
    if (kind === "archive" || kind === "installer") {
      const records = await instanceDownloadRecords({ dataDir: base, instance, coreReceipts });
      const record = records.records.find(row => row.kind === kind && row.hashes.sha256 === id);
      if (!record) throw missing();
      const installer = kind === "installer";
      const proof = installer ? { source: record.source, sha1: record.hashes.sha1 } : { archive: true };
      const object = unscoped(session) && record.size != null ? cached(id, record.size, proof) : null;
      return { key: object ? `cache:${id}` : `${kind}:${instanceId}:${id}`, instanceId,
        name: record.name, owner: object ? "共享缓存" : "实例来源记录",
        location: installer ? "实例安装器记录" : "实例导入记录", ...object };
    }
    if (kind === "imported-mod") {
      const { importedModInventory } = await import("../components/imported-inventory.mjs");
      const inventory = await importedModInventory(root);
      const entry = inventory.entries.find(row => row.path === `mods/${id}`);
      if (!entry) throw missing();
      const file = path.join(root, entry.path);
      return { key: `imported-mod:${instanceId}:${id}:${entry.sha256}`, instanceId, name: path.basename(file),
        owner: "整合包导入的实例文件", location: entry.path, ...(checkedFile(file, { size: entry.size }) ? { file } : {}) };
    }
    const { COMPONENT_DIRS, removalRevision } = await import("../components/install.mjs");
    const { readPendingRemoval } = await import("../components/crash-journal.mjs");
    const { data: index } = await readDownloadMetadata(root, ".mc-components", "index.json");
    const removal = await readPendingRemoval({ dataDir: base, instanceId }).catch(() => {
      throw blocked("组件移除记录无法确认。请先恢复此实例的组件状态。");
    });
    const removing = removal?.componentId === id;
    const entry = Object.hasOwn(index?.components ?? {}, id) ? index.components[id]
      : removing ? index?.removedComponents?.[removal.txnId]?.component : null;
    if (!entry || entry.id !== id || !Object.hasOwn(COMPONENT_DIRS, entry.kind) || !safeName(entry.file)) throw missing();
    const relative = path.join(COMPONENT_DIRS[entry.kind], entry.enabled ? entry.file : `${entry.file}.disabled`);
    const file = path.join(root, relative);
    const available = !removing && entry.path === relative && checkedFile(file, { size: entry.size });
    return { key: `component:${instanceId}:${id}`, instanceId, name: entry.file, owner: "实例组件副本",
      location: relative, ...(available ? { file } : {}),
      ...(session.scopes.includes("operate") && (available || removing) ? { componentRemoval: {
        revision: removalRevision(entry),
        blocked: instance.state !== "stopped" ? "请先停止实例。" : removal && removal.componentId !== id ? "请先完成其他组件的移除。" : null,
      } } : {}) };
  }

  function canEdit(session) {
    return session.scopes.includes("operate");
  }

  function annotationFor(target) {
    const note = notes.get(target.key);
    return { title: note?.title ?? "", note: note?.note ?? "",
      revision: createHash("sha256").update(JSON.stringify([target.key, note?.revision ?? null])).digest("hex") };
  }

  function view(target, session) {
    const cacheRemoval = target.sha256 && unscoped(session) && canEdit(session)
      ? { revision: target.fileRevision, blocked: protection(target.sha256) } : null;
    return { name: target.name, owner: target.owner, location: target.location, annotation: annotationFor(target),
      canEdit: !target.readOnly && canEdit(session), canReveal: Boolean(target.file),
      cacheRemoval, componentRemoval: target.componentRemoval ?? null };
  }

  return {
    async get(ref, session) {
      return view(await resolve(ref, session), session);
    },
    async annotate(ref, input, session) {
      if (!session?.scopes?.includes("operate")) throw ERRORS.FORBIDDEN();
      const target = await resolve(ref, session);
      if (target.readOnly) throw ERRORS.FORBIDDEN();
      const { annotation, expectedRevision } = input ?? {};
      if (typeof annotation?.title !== "string" || annotation.title.trim().length > 80 ||
          typeof annotation.note !== "string" || annotation.note.trim().length > 500 ||
          /[\u0000-\u001f\u007f]/u.test(annotation.title) || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(annotation.note)) {
        throw ERRORS.BAD_REQUEST("显示名称最多 80 字，备注最多 500 字。");
      }
      if (annotationFor(target).revision !== expectedRevision) throw ERRORS.PRECONDITION_FAILED("管理信息或当前文件已变化，请重新读取。");
      db.exec("BEGIN IMMEDIATE");
      try {
        update.run(target.key, annotation.title.trim(), annotation.note.trim(), randomUUID());
        audit.append({ actor: session.actor, instanceId: target.instanceId, action: "downloads.resource.annotate", detail: { key: target.key } });
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return view(target, session);
    },
    async removeCache(ref, input, session) {
      if (!session?.scopes?.includes("operate") || !unscoped(session)) throw ERRORS.FORBIDDEN();
      if (input?.confirm !== true || typeof input.expectedRevision !== "string" || !SHA.test(input.expectedRevision)) {
        throw ERRORS.BAD_REQUEST("请核对此缓存文件并确认移除。");
      }
      const target = await resolve(ref, session);
      if (!target.sha256 || !target.fileRevision) throw blocked("此记录不能移除共享缓存。");
      const reason = protection(target.sha256);
      if (reason) throw blocked(reason);
      const stat = checkedFile(target.file, { immutable: true });
      if (!stat || fileRevision(target.file, stat) !== input.expectedRevision) throw ERRORS.PRECONDITION_FAILED("缓存文件已变化，请重新核对。");
      const directory = path.dirname(target.file);
      if (fs.readdirSync(directory).some(name => name !== "blob" && name !== "meta.json")) {
        throw blocked("缓存目录包含无法识别的文件。");
      }
      const retired = path.join(cacheRoot, `.retired-${randomUUID()}`);
      // macOS may require owner-write on the directory being renamed.
      // Never chmod a path after moving it: keep the exact directory open,
      // restore its mode on either rename or audit failure, and keep the
      // immutable files themselves read-only throughout.
      const handle = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY);
      try {
        const prior = fs.fstatSync(handle);
        const matches = name => {
          const current = fs.lstatSync(name);
          return current.dev === prior.dev && current.ino === prior.ino;
        };
        let committed = false;
        try {
          fs.fchmodSync(handle, 0o700);
          if (!matches(directory)) throw ERRORS.PRECONDITION_FAILED("缓存目录已变化，请重新核对。");
          const receipts = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='core_library_receipt'").get();
          fs.renameSync(directory, retired);
          try {
            if (receipts) {
              db.exec("BEGIN IMMEDIATE");
              db.prepare("DELETE FROM core_library_receipt WHERE sha256=?").run(target.sha256);
            }
            audit.append({ actor: session.actor, instanceId: target.instanceId, action: "downloads.cache.remove", detail: { sha256: target.sha256 } });
            if (receipts) db.exec("COMMIT");
          } catch (error) {
            if (receipts && db.isTransaction) db.exec("ROLLBACK");
            if (matches(retired)) fs.renameSync(retired, directory);
            throw error;
          }
          committed = true;
        } finally {
          if (!committed) fs.fchmodSync(handle, prior.mode & 0o777);
        }
        if (!matches(retired)) return { removed: true, cleanupPending: true };
      } finally {
        fs.closeSync(handle);
      }
      try {
        fs.rmSync(retired, { recursive: true });
        return { removed: true, cleanupPending: false };
      } catch {
        return { removed: true, cleanupPending: true };
      }
    },
    async desktopPath(ref, session) {
      if (session?.clientName !== "static-local" || session.expiresAtMs !== null || !session.sessionId?.startsWith("sid_")) throw ERRORS.FORBIDDEN();
      if (!ref || Object.keys(ref).some(key => !["id", "kind", "instanceId"].includes(key))) throw ERRORS.BAD_REQUEST();
      const target = await resolve(ref, session);
      const st = target.file && checkedFile(target.file);
      if (!st) throw missing();
      return { file: target.file, device: st.dev, inode: st.ino };
    },
  };
}
