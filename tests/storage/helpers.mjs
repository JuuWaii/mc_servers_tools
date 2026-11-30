// 测试公共 helper：构造 isolated fixture、假 runtime、事件记录。
// 只写 tests/storage 下的临时目录（.local/storage-test，gitignore），不启动真实 Minecraft。
import fs from 'node:fs';
import path from 'node:path';
import { TEST_ROOT, ensureDir } from './lib/util.mjs';
import { makeWorld } from './lib/fixtures.mjs';

const ownFixtures=new Map();
process.once('exit',()=>{
  if(process.env.MC_STORAGE_KEEP_TEST_FIXTURES==='1')return;
  for(const [dir,identity] of ownFixtures){
    try{
      const st=fs.lstatSync(dir);
      if(st.isDirectory()&&st.dev===identity.dev&&st.ino===identity.ino&&fs.realpathSync(dir)===dir)fs.rmSync(dir,{recursive:true,force:true});
    }catch(err){if(err.code!=='ENOENT'){process.stderr.write('Failed to remove a storage unit fixture\n');process.exitCode ||= 1;}}
  }
});
export function testDir(label = 'case') {
  if(typeof label!=='string'||!/^[A-Za-z0-9_-]{1,100}$/.test(label))throw new TypeError('Invalid storage fixture label');
  const parent=fs.realpathSync(ensureDir(path.join(TEST_ROOT,'unit')));
  const dir=fs.mkdtempSync(path.join(parent,`${label}-${process.pid}-`));
  ownFixtures.set(dir,fs.lstatSync(dir));
  return dir;
}

/**
 * 建一个隔离实例目录（含 world），返回 storage 需要的 instance 形态。
 * 与真实实例同构：rootDir + world/ + server.properties + 其它可变目录。
 */
export function makeTestInstance(rootDir, opts = {}) {
  const {
    id = 'inst-test',
    name = '测试实例',
    mcVersion = '1.21.4',
    core = { type: 'paper', version: '1.21.4-232', loader: null, loaderVersion: null },
    javaBinding = { runtimeId: 'java-21-temurin-21.0.5+11', vendor: 'temurin', build: '21.0.5+11', arch: 'aarch64', verified: true },
    worlds = [{ relPath: 'world', levelName: '测试世界' }],
    state = 'stopped',
    extraWorlds = [],
  } = opts;
  ensureDir(rootDir);
  ensureDir(path.join(rootDir, '.mc-tools'));
  for (const world of worlds) makeWorld(path.join(rootDir, world.relPath), { levelName: world.levelName ?? name, regionCount: world.regionCount ?? 3, regionMiB: world.regionMiB ?? 1, dimRegionCount: 1, playerdataCount: 3 });
  for (const world of extraWorlds) makeWorld(path.join(rootDir, world.relPath), { levelName: world.levelName ?? name, regionCount: 1, regionMiB: 1, dimRegionCount: 0, playerdataCount: 1 });
  fs.writeFileSync(path.join(rootDir, 'server.properties'), `level-name=${worlds[0]?.relPath ?? 'world'}\nmotd=storage-test\n`);
  return {
    id,
    name,
    rootDir,
    mcVersion,
    core,
    javaBinding,
    javaBindingId: javaBinding?.runtimeId ?? null,
    state,
    createdAtMs: Date.now(),
  };
}

export function fakeEvents() {
  const events = [];
  return {
    events,
    publish(topic, data, meta = {}) {
      events.push({ topic, data, instanceId: meta.instanceId ?? null });
    },
  };
}

/**
 * 假 runtime：一个实例映射；running 可切换；adapter 可注入。
 * stop 记录调用，默认把 running 置 false。
 */
export function fakeRuntime(instances, { running = false, adapter = null, stopBehavior = 'stop' } = {}) {
  const map = new Map(instances.map((i) => [i.id, i]));
  const state = { running: new Map(instances.map((i) => [i.id, running])), stopCalls: [], adapterCalls: [] };
  return {
    state,
    get(instanceId) {
      const inst = map.get(instanceId);
      if (!inst) throw Object.assign(new Error('not found'), { code: 'INSTANCE_NOT_FOUND' });
      return inst;
    },
    isRunning(instanceId) {
      return Boolean(state.running.get(instanceId));
    },
    adapterFor(instanceId) {
      state.adapterCalls.push(instanceId);
      return (
        adapter ?? {
          capability: () => 'unsupported',
          quiesce: async () => {
            throw new Error('unsupported');
          },
          release: async () => {},
        }
      );
    },
    async stop(instanceId) {
      state.stopCalls.push(instanceId);
      if (stopBehavior === 'stop') {
        state.running.set(instanceId, false);
        return { stopped: true, pid: 12345 };
      }
      return { stopped: false, pid: 12345 };
    },
  };
}
