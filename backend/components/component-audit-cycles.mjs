// A vertex lies on a load-order cycle iff its strongly connected component
// has more than one member. Callers exclude self-edges and bound the graph.
export function cycles(graph, report) {
  const order = new Map(), low = new Map(), stack = [], pending = new Set();
  function visit(name) {
    low.set(name, order.size);
    order.set(name, order.size);
    stack.push(name);
    pending.add(name);
    for (const next of graph.get(name) ?? []) {
      if (!order.has(next)) {
        visit(next);
        low.set(name, Math.min(low.get(name), low.get(next)));
      } else if (pending.has(next)) low.set(name, Math.min(low.get(name), order.get(next)));
    }
    if (low.get(name) !== order.get(name)) return;
    const cyclic = stack.at(-1) !== name;
    let member;
    do {
      member = stack.pop();
      pending.delete(member);
      if (cyclic) report(member);
    } while (member !== name);
  }
  for (const name of graph.keys()) if (!order.has(name)) visit(name);
}
