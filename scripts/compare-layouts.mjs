// Compare the ComputeChannel types FLOP Inspect decodes across runtimes, from finalized metadata.
// Usage: node scripts/compare-layouts.mjs testnet:1024892 testnet:1024891 devnet:5655992 ...
// The first argument is the reference; each other block is compared with it. Read-only public RPC.
import { TypeRegistry, Metadata } from '@polkadot/types';
import { openRpc } from '../src/rpc.mjs';
import { getProfile } from '../src/profiles.mjs';
const targets = process.argv.slice(2).map(arg => { const [net, h] = arg.split(':'); return { net, height: Number(h) }; });
const rpcs = {};
const conn = async net => (rpcs[net] ??= openRpc(getProfile(net).rpcWss, { timeoutMs: 30000 }));
const load = async ({ net, height }) => {
  const rpc = await conn(net);
  const hash = await rpc.send('chain_getBlockHash', [height]);
  const rv = await rpc.send('state_getRuntimeVersion', [hash]);
  const hex = await rpc.send('state_call', ['Metadata_metadata_at_version', '0x10000000', hash]);
  const reg = new TypeRegistry();
  let u = reg.createType('Option<OpaqueMetadata>', hex).unwrap().toU8a(true);
  const i = u.findIndex((b, k) => b === 0x6d && u[k + 1] === 0x65 && u[k + 2] === 0x74 && u[k + 3] === 0x61);
  const md = new Metadata(reg, u.subarray(i));
  reg.setMetadata(md);
  return { height: `${net}:${height}`, hash, spec: `${rv.specName}/${rv.specVersion}`, tx: rv.transactionVersion, reg, md };
};
// Structural, name-resolved type description, independent of lookup indices.
const describe = (reg, id, seen = new Map(), depth = 0) => {
  if (seen.has(id)) return `#rec(${seen.get(id)})`;
  const t = reg.lookup.getSiType(id);
  const path = t.path.map(p => p.toString()).join('::');
  seen.set(id, path || String(id));
  const d = t.def;
  const sub = x => describe(reg, x, new Map(seen), depth + 1);
  let out;
  if (d.isComposite) out = `{${d.asComposite.fields.map(f => `${f.name.toString()}:${sub(f.type)}`).join(',')}}`;
  else if (d.isVariant) out = `<${d.asVariant.variants.map(v => `${v.index.toNumber()}=${v.name.toString()}(${v.fields.map(f => `${f.name.toString()}:${sub(f.type)}`).join(',')})`).join('|')}>`;
  else if (d.isSequence) out = `Vec<${sub(d.asSequence.type)}>`;
  else if (d.isArray) out = `[${sub(d.asArray.type)};${d.asArray.len.toNumber()}]`;
  else if (d.isTuple) out = `(${d.asTuple.map(sub).join(',')})`;
  else if (d.isPrimitive) out = d.asPrimitive.toString();
  else if (d.isCompact) out = `Compact<${sub(d.asCompact.type)}>`;
  else if (d.isBitSequence) out = 'BitSeq';
  else out = d.type;
  return `${path}${out}`;
};
const extract = ({ reg, md }) => {
  const out = {};
  for (const p of md.asLatest.pallets) {
    const name = p.name.toString();
    if (!['ComputeChannel', 'Assets', 'System'].includes(name)) continue;
    if (name === 'ComputeChannel' && p.storage.isSome) {
      for (const e of p.storage.unwrap().items) {
        const n = e.name.toString();
        if (!['Channels', 'ToplocEscalations', 'Disputes', 'ForwardPositions', 'SettlementTariffPay', 'ChallengeWindowExtensions'].includes(n)) continue;
        const ty = e.type;
        out[`storage.${name}.${n}`] = ty.isMap ? `map hashers=${ty.asMap.hashers.map(h=>h.toString())} key=${describe(reg, ty.asMap.key)} value=${describe(reg, ty.asMap.value)}` : `plain ${describe(reg, ty.asPlain)}`;
      }
    }
    if (p.events.isSome) {
      const v = reg.lookup.getSiType(p.events.unwrap().type).def.asVariant.variants;
      for (const ev of v) {
        const n = ev.name.toString();
        if (name === 'System' && !['ExtrinsicSuccess', 'ExtrinsicFailed'].includes(n)) continue;
        if (name === 'Assets' && n !== 'Issued') continue;
        out[`event.${name}.${n}`] = `${ev.index.toNumber()}:${ev.fields.map(f => `${f.name.toString()}:${describe(reg, f.type)}`).join(',')}`;
      }
    }
  }
  return out;
};
const views = [];
for (const h of targets) { const v = await load(h); views.push({ ...v, items: extract(v) }); console.log(h, v.hash, v.spec, v.tx, Object.keys(views.at(-1).items).length); }
const [a, ...rest] = views;
const terminal = ['Settled','TimedOutRefunded','ForceOpenExpired','DegradedRefunded','ToplocEscalationTimedOut','ForwardSettled','AuditDataForfeited','UnrecoverableTranscriptVoided','FraudUpheld','ToplocFraudUpheld'].map(n => `event.ComputeChannel.${n}`);
const relevant = [...Object.keys(a.items).filter(k => k.startsWith('storage.')), ...terminal, 'event.Assets.Issued', 'event.System.ExtrinsicSuccess'];
let differing = 0;
for (const b of rest) {
  const diff = relevant.filter(k => a.items[k] !== b.items[k]);
  console.log(`${a.spec} vs ${b.spec}: relevant keys ${relevant.length}, differing: ${diff.length ? diff.join(', ') : 'none'}`);
  differing += diff.length;
  for (const k of diff) console.log(' ', k, '\n   A', a.items[k]?.slice(0, 400), '\n   B', b.items[k]?.slice(0, 400));
}
for (const r of Object.values(rpcs)) await (await r).disconnect();
process.exit(differing ? 1 : 0);

