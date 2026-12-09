import groups from "../../src/data/merchant-color-groups.json" with { type: "json" };
import { isOffSale } from "./off-sale.mjs";

// The first existing parent ID remains the shopping group even if that color sells out.
// Membership is explicit so similar names and prints on different garments stay separate.
const byItem = new Map(groups.flatMap(group => group.itemIds.map(id => [id, group])));

export function merchantGroupId(product) {
  return byItem.get(product.squareItemId)?.itemIds[0] ?? product.squareItemId;
}

export function merchantGroupName(product) {
  return byItem.get(product.squareItemId)?.style ?? product.title;
}

export function otherColors(product, catalog) {
  const group = byItem.get(product.squareItemId);
  if (!group) return [];
  return catalog.filter(item =>
    item.slug !== product.slug && !isOffSale(item.slug) && byItem.get(item.squareItemId) === group
  );
}

export function merchantVariationAxes(product, siblings) {
  const family = [product, ...siblings];
  const axes = [];
  if (new Set(family.flatMap(item => item.variants.map(variant => variant.size))).size > 1) axes.push("size");
  if (new Set(family.map(item => item.color)).size > 1) axes.push("color");
  return axes;
}
