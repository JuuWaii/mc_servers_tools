import assert from 'node:assert/strict';
import {test} from 'node:test';
import {gzipSync} from 'node:zlib';
import {readWorldDataVersion} from './round78-paper-upgrade-worlds.mjs';
const header=(type,name)=>{const n=Buffer.from(name),prefix=Buffer.alloc(3);prefix[0]=type;prefix.writeUInt16BE(n.length,1);return Buffer.concat([prefix,n]);};
const int=(n)=>{const v=Buffer.alloc(4);v.writeInt32BE(n);return v;};
const end=Buffer.from([0]);
const tag=(type,name,value)=>Buffer.concat([header(type,name),value]);
const compound=(name,...members)=>tag(10,name,Buffer.concat([...members,end]));
const version=n=>tag(3,'DataVersion',int(n));
test('world DataVersion is the exact TAG_Int under root Data',()=>{
  assert.equal(readWorldDataVersion(gzipSync(compound('',version(3700),compound('Data',version(4189))))),4189);
  assert.throws(()=>readWorldDataVersion(gzipSync(compound('',compound('Data',tag(3,'LastDataVersion',int(4189)))))));
  assert.throws(()=>readWorldDataVersion(gzipSync(compound('',compound('Data',tag(1,'DataVersion',Buffer.from([1])))))));
});
test('world DataVersion rejects ambiguous, truncated, and oversized NBT',()=>{
  assert.throws(()=>readWorldDataVersion(gzipSync(compound('',compound('Data',version(3700),version(4189))))));
  assert.throws(()=>readWorldDataVersion(gzipSync(compound('',compound('Data',version(4189))).subarray(0,-1))));
  assert.throws(()=>readWorldDataVersion(gzipSync(Buffer.alloc(2*1024*1024+1))));
});
