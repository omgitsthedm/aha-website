import { merchantGroupId, merchantGroupName, merchantVariationAxes, otherColors } from "./merchant-groups.mjs";
import { isOffSale } from "./off-sale.mjs";
import { RETURN_POLICY, SHIPPING_DETAILS } from "./offer-terms.mjs";

function sizeUrl(origin, product, variant) {
  return `${origin}/shop/${product.slug}/?size=${encodeURIComponent(variant.size)}`;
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
    ...(multiColor ? {} : { description: product.description, color: product.color, material: product.composition }),
    ...(multiColor ? {} : { image: gallery }), variesBy, hasVariant: [...localVariants, ...otherVariants]
  };
}
