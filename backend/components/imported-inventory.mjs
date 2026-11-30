// Display-only import provenance. Never interprets manifest rows as managed
// component IDs, reads JAR bytes, or grants any mutating action.
import {constants} from 'node:fs';
import {lstat, open, realpath} from 'node:fs/promises';
import path from 'node:path';

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ROWS = 4096;
const SHA = /^[0-9a-f]{64}$/;
const MOD = /^mods\/[A-Za-z0-9_+.-]{1,220}\.jar$/i;
const out = (status, entries = [], archiveSha256 = null) => ({status, readOnly:true, managed:false, archiveSha256, entries});
function same(a,b) {
  return a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.mode===b.mode && a.nlink===b.nlink && a.ctimeMs===b.ctimeMs && a.mtimeMs===b.mtimeMs;
}
export async function importedModInventory(instanceRoot) {
  let h;
  try {
    if (typeof instanceRoot !== 'string' || !path.isAbsolute(instanceRoot) || path.normalize(instanceRoot)!==instanceRoot) return out('unavailable');
    const root = await lstat(instanceRoot);
    if (!root.isDirectory() || root.isSymbolicLink() || await realpath(instanceRoot)!==instanceRoot) return out('unavailable');
    const file = path.join(instanceRoot,'.mc-import.json');
    const pre = await lstat(file).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
    if (!pre) return out('absent');
    if (!pre.isFile() || pre.nlink!==1 || pre.size<2 || pre.size>MAX_BYTES) return out('unavailable');
    h = await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    if (!same(pre,await h.stat())) return out('unavailable');
    const bytes=Buffer.alloc(pre.size);
    let offset=0;
    while(offset<bytes.length){
      const {bytesRead}=await h.read(bytes,offset,bytes.length-offset,offset);
      if (!bytesRead) return out('unavailable');
      offset+=bytesRead;
    }
    if (!same(pre,await h.stat()) || !same(pre,await lstat(file)) || !same(root,await lstat(instanceRoot))) return out('unavailable');
    const journal=JSON.parse(bytes.toString('utf8'));
    if (journal?.schemaVersion!==2 || journal.source?.kind!=='mrpack' || !SHA.test(journal.source.sha256??'') || !Array.isArray(journal.files) || journal.files.length>MAX_ROWS) return out('unavailable');
    const seen=new Set(),entries=[];
    for (const f of journal.files) {
      if (typeof f?.path!=='string' || !MOD.test(f.path)) continue;
      const key=f.path.toLowerCase();
      if (seen.has(key) || typeof f.sha256!=='string' || !SHA.test(f.sha256) || !Number.isSafeInteger(f.size) || f.size<1) return out('unavailable');
      seen.add(key);
      entries.push({path:f.path,sha256:f.sha256,size:f.size,kind:'mod',origin:'import-manifest',managed:false});
    }
    entries.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
    return out('manifest-only',entries,journal.source.sha256);
  } catch {
    return out('unavailable'); // never leak private paths or parser text
  } finally {
    await h?.close().catch(()=>{});
  }
}
