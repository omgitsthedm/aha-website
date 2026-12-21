export interface SelectionVariant {
  id: string;
  sku: string;
  size: string;
  slug: string;
  title: string;
  price: number;
}
const MAX_QUANTITY = 10;

export function recoverSelection(search: string, variants: SelectionVariant[]) {
  const params = new URLSearchParams(search);
  // A reminder and a social selection are alternative snapshots, never two
  // additive orders. A repeated query key is ambiguous even if one is empty.
  const inputs = [...params.getAll('bag'), ...params.getAll('products')];
  const raw = inputs[0] || '';
  const lines: (SelectionVariant & { quantity: number })[] = [];
  const byId = new Map(variants.flatMap(v => [[v.id, v], [v.sku, v]] as const));
  const reminder = params.has('bag');
  let incomplete = inputs.length > 1 || (inputs.length === 1 && !raw)
    || raw.length > (reminder ? 8192 : 4096);
  if (!incomplete && raw) {
    for (const entry of raw.split(',')) {
      const [id, amount, extra] = entry.split(':');
      const hit = byId.get(id || '');
      const quantity = Number(amount);
      if (!hit || (reminder && hit.id !== id) || extra !== undefined || !/^\d+$/.test(amount || '') || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
        incomplete = true;
        continue;
      }
      const previous = lines.find(line => line.id === hit.id);
      if (previous) {
        if (reminder || previous.quantity + quantity > MAX_QUANTITY) { incomplete = true; continue; }
        previous.quantity += quantity;
      } else lines.push({ ...hit, quantity });
    }
  }
  return { lines, incomplete, coupon: (params.get('coupon') || '').slice(0, 80) };
}
