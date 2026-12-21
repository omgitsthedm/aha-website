import { merchantGroupId, merchantGroupName, merchantVariationAxes, otherColors } from "./merchant-groups.mjs";
import { isOffSale } from "./off-sale.mjs";
import { RETURN_POLICY, SHIPPING_DETAILS } from "./offer-terms.mjs";

function sizeUrl(origin, product, variant) {
  return `${origin}/shop/${product.slug}/?size=${encodeURIComponent(variant.size)}`;
}

// Every color page describes the same group. Garment colors, fiber percentages
// and ink can differ, so keep those details on the individual variants.
function groupDescription(product, siblings) {
  if (!siblings.length) return product.description;
  const shared = (...keys) => keys.every(key =>
    product[key] && siblings.every(other => other[key] === product[key])
  );
  if (product.typeLabel === "Beanie") {
    if (!shared("typeLabel", "blank", "fit")) return undefined;
    return `${product.blank} beanie, ${product.fit}.`;
  }
  if (!shared("typeLabel", "weightOz", "fabricType", "fit")) return undefined;
  return `${merchantGroupName(product)} in ${product.weightOz} oz ${product.fabricType} with a ${product.fit} fit.`;
}

export function productGroupSchema(product, catalog, origin) {
  const groupId = merchantGroupId(product);
  const siblings = otherColors(product, catalog);
  const multiColor = siblings.length > 0;
  const gallery = product.gallery.slice(0, 4).map(shot => new URL(shot.feedImage, origin).href);
  const variesBy = merchantVariationAxes(product, siblings).map(axis => `https://schema.org/${axis}`);
  const localVariants = product.variants.map(variant => ({
    "@type": "Product",
    name: `${product.title} — ${product.color} — ${variant.size}`,
    description: product.description,
    sku: variant.sku,
    size: variant.size,
    color: product.color,
    material: product.composition,
    image: gallery[0],
    offers: {
      "@type": "Offer", url: sizeUrl(origin, product, variant),
      price: product.price, priceCurrency: "USD",
      availability: isOffSale(product.slug) ? "https://schema.org/Discontinued" : "https://schema.org/InStock",
      itemCondition: "https://schema.org/NewCondition",
      seller: { "@type": "Organization", name: "After Hours Agenda" },
      shippingDetails: SHIPPING_DETAILS, hasMerchantReturnPolicy: RETURN_POLICY
    }
  }));
  const otherVariants = siblings.flatMap(item => item.variants.map(variant =>
    ({ "@type": "Product", url: sizeUrl(origin, item, variant) })
  ));
  return {
    "@context": "https://schema.org", "@type": "ProductGroup",
    name: merchantGroupName(product),
    productGroupID: groupId, brand: { "@type": "Brand", name: "After Hours Agenda" },
    description: groupDescription(product, siblings),
    ...(multiColor ? {} : { color: product.color, material: product.composition }),
    ...(multiColor ? {} : { image: gallery }), variesBy, hasVariant: [...localVariants, ...otherVariants]
  };
}
