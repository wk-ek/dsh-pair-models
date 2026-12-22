// Native dsh-session-projection unit; delivery, checkpointing and cold-log replay
// belong to the host. No profile paths, message text or provider credentials.
const nat = v => Number.isSafeInteger(v) && v >= 0;
const id = v => typeof v === 'string' && v.length > 0;
const unwrap = v => v !== null && typeof v === 'object' && typeof v.get === 'function' ? v.get() : v;
const text = v => typeof v === 'string' ? v.toLowerCase() : '';
// Accept either a fixed executor route or a getter read at each classification,
// so a volatile executor route change applies to subsequent events without
// re-registering the projection (and without invalidating checkpoints).
function identity(executor) {
  const read = typeof executor === 'function' ? executor : () => executor;
  return (source) => {
    if (!id(source?.provider) || !id(source?.model)) return 'unknown';
    const current = read() ?? {};
    const provider = text(unwrap(current.provider));
    const model = text(unwrap(current.model));
    if (source.provider.toLowerCase() !== provider) return 'other';
    return model && source.model.toLowerCase() !== model ? 'other' : 'target';
  };
}
const validView = v => v && nat(v.totalTokens) && nat(v.reported) && nat(v.missing)
  && Array.isArray(v.childIds) && v.childIds.every(id) && new Set(v.childIds).size === v.childIds.length;
const parser = valid => ({ parse(value) { if (!valid(value)) throw new TypeError('Invalid pairTokenUsage projection'); return value; } });
const wireView = ({totalTokens,reported,missing,childIds}) => ({totalTokens,reported,missing,childIds});
// A stream can repeat/update its cumulative usage; the assembled message is
// authoritative. Only for an absent summary use the last usage snapshot once.
function total(data) {
  let usage = data.usage;
  if (usage == null && Array.isArray(data.stream)) {
    for (let i=data.stream.length-1; i>=0; i--) {
      const entry=data.stream[i];
      if (entry?.type === 'chunk' && entry.chunk?.type === 'usage') { usage=entry.chunk.usage; break; }
    }
  }
  return nat(usage?.totalTokens) ? usage.totalTokens : null;
}
/**
 * Build the projection unit for one resolved executor route/capability.
 * stateVersion is bumped whenever a fold rule changes, so stale checkpoints are discarded.
 */
export function createPairUsageProjection(executor = { provider: 'deepseek-account', model: 'deepseek-flash' }) {
  const identify = identity(executor);
  return {
    key:'pairTokenUsage', stateVersion:2,
    stateSchema:parser(s => validView(s) && typeof s.child === 'boolean' && Number.isSafeInteger(s.last) && s.last >= -1
      && ['target','other','unknown'].includes(s.route) && typeof s.settled === 'boolean'),
    init(header, inheritedEventCount) {
      return {totalTokens:0, reported:0, missing:0, childIds:[], child:header.origin === 'subagent' || header.delegationDepth > 0,
        last:(inheritedEventCount ?? 0)-1, route:'unknown', settled:false};
    },
    apply(s,event) {
      const {type,data,seq}=event;
      // The host guarantees ordered contiguous replay, including inherited prefix.
      // Guard the fork boundary and repeated delivery of the same durable seq.
      if (!nat(seq) || seq<=s.last) return s;
      if (type === 'tool-workflow/agent-start' && !s.child && id(data.childId) && !s.childIds.includes(data.childId))
        return {...s,last:seq,childIds:[...s.childIds,data.childId]};
      if (s.child && (type==='request/context' || type==='request/header')) {
        const route=identify(type==='request/context'?data:data.header?.config);
        return route===s.route?s:{...s,last:seq,route};
      }
      if (type==='step/start') return s.settled?{...s,last:seq,settled:false}:s;
      // A step may settle several transport attempts. An attempt without usage is
      // unknown, not free. At step/end count a no-settlement step at most once.
      if (type !== 'assistant/message' && type !== 'assistant/attempt' && (type !== 'step/end' || s.settled)) return s;
      const messageRoute=identify(data.message?.source);
      const route = !s.child ? 'target' : messageRoute==='unknown'?s.route:messageRoute;
      const next={...s,last:seq,settled:true};
      if (route==='other') return next;
      const n=route==='target' && type!=='step/end'?total(data):null;
      if(n===null || !nat(s.totalTokens+n)) next.missing++;
      else {next.reported++;next.totalTokens+=n;}
      return next;
    },
    wire:{viewSchema:parser(validView),view:wireView},
  };
}

/** Backwards-compatible default projection (executor deepseek-account/deepseek-flash). */
export const pairUsageProjection = createPairUsageProjection();

export function registerPairUsage(ctx, executor) {
  ctx.sessionProjections.register(createPairUsageProjection(executor));
}
