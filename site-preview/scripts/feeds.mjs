import { merchantGroupId, merchantGroupName, merchantVariationAxes, otherColors } from "../server/catalog/merchant-groups.mjs";
import { formatGarmentInches } from "../server/catalog/garments.mjs";
import { RETURN_POLICY, SHIPPING_DETAILS } from "../server/catalog/offer-terms.mjs";
import {mkdir,writeFile} from 'node:fs/promises';
import {gzipSync} from 'node:zlib';
import products from '../src/data/products.json' with {type:'json'};
import {releasedProducts} from '../server/catalog/drops.mjs';
import {onSale} from '../server/catalog/off-sale.mjs';
const escape=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&apos;');
const tag=(name,value)=>`<g:${name}>${escape(value)}</g:${name}>`;
function feedMetadata(product){
 if(!product.feed||typeof product.feed!=='object')throw new Error(`${product.slug} is missing required feed metadata.`);
 const {googleProductCategory,productType}=product.feed;
 if(typeof googleProductCategory!=='string'||!googleProductCategory.trim()||typeof productType!=='string'||!productType.trim())throw new Error(`${product.slug} has incomplete feed metadata.`);
 return {googleProductCategory,productType};
}

function googleShoppingDetails(product, variant, axes) {
  const tags = [];
  if (axes.length) {
    tags.push(tag('item_group_title', merchantGroupName(product)));
    for (const name of axes) {
      const value = name === 'size' ? variant.size : product.color;
      tags.push(`<g:variant_option>${tag('name', name)}${tag('value', value)}</g:variant_option>`);
    }
  }
  const row = product.sizeGuide?.find(measurement => measurement.size === variant.size);
  if (!row) return tags;
  const fields = product.typeLabel === 'Beanie'
    ? [['height', 'Unfolded height']]
    : [['chestWidth', 'Chest width (laid flat)'], ['bodyLength', 'Body length']];
  if (product.typeLabel !== 'Beanie' && product.sizeGuide.every(size => Number.isFinite(size.sleeveLength))) {
    fields.push(['sleeveLength', 'Sleeve length']);
  }
  for (const [field, name] of fields) {
    const inches = row[field];
    if (!Number.isFinite(inches) || inches <= 0) continue;
    tags.push('<g:product_detail>'
      + tag('section_name', 'Finished garment measurements')
      + tag('attribute_name', name)
      + tag('attribute_value', formatGarmentInches(inches) + ' in')
      + '</g:product_detail>');
  }
  return tags;
}
/** Google/Meta feed XML. Live products (published without a deploy) reuse this at runtime. */
export function feedXml(list,origin,channel='google'){
 if(!['google','meta'].includes(channel))throw new Error('Unsupported shopping feed channel.');
 const {handlingTime, transitTime} = SHIPPING_DETAILS.deliveryTime;
 const speed = channel === 'google' ? [
   tag('min_handling_time', handlingTime.minValue), tag('max_handling_time', handlingTime.maxValue),
   tag('min_transit_time', transitTime.minValue), tag('max_transit_time', transitTime.maxValue),
 ].join('') : '';
 const shipping = '<g:shipping>' + tag('country','US') + tag('service','Standard')
   + tag('price','0.00 USD') + speed + '</g:shipping>';
 const items = list.flatMap(product => {
  const axes = channel === 'google' ? merchantVariationAxes(product, otherColors(product, list)) : [];
  return product.variants.map(variant => {
  const {googleProductCategory,productType}=feedMetadata(product);
  // Keep the control colors and other destinations on the existing product name.
  const title=channel==='google' && product.slug==='insomniac-ss4500-black'
    ? `Black Graphic Hoodie with Back Print — Insomniac — ${variant.size}`
    : `${product.title} — ${product.color} — ${variant.size}`;
  // Both Meta shops share this feed; do not mislabel Instagram visits as Facebook.
  const link=`${origin}/shop/${product.slug}/?size=${encodeURIComponent(variant.size)}&utm_source=${channel}&utm_medium=${channel==='google'?'organic':'organic_social'}&utm_campaign=shopping`;
  return '<item>'+[
   tag('id',variant.id),tag('item_group_id',merchantGroupId(product)),
   // Google ignores structured attributes if plain duplicates exist. Keep Meta's original fields.
   ...(channel === 'google' ? [] : [tag('title',title),tag('description',product.description)]),
   ...(channel === 'google' ? googleShoppingDetails(product, variant, axes) : []),
   `<g:structured_title>${tag('digital_source_type','trained_algorithmic_media')}${tag('content',title)}</g:structured_title>`,
   `<g:structured_description>${tag('digital_source_type','trained_algorithmic_media')}${tag('content',product.description)}</g:structured_description>`,
   tag('link',link),tag('image_link',origin+product.gallery[0].feedImage),
   ...product.gallery.slice(1).map(image=>tag('additional_image_link',origin+image.feedImage)),
   // Meta: owner-authorized made-to-order Shop allocation, refreshed by scheduled feed; not physical inventory or a perpetual-stock guarantee.
   tag('availability',channel==='meta'?'in stock':'in_stock'),...(channel==='meta'?[tag('quantity_to_sell_on_facebook','10')]:[]),tag('condition','new'),tag('price',`${product.price.toFixed(2)} USD`),tag('brand','After Hours Agenda'),tag('identifier_exists','no'),
   tag('google_product_category',googleProductCategory),tag('product_type',productType),
   tag('color',product.color),tag('size',variant.size),tag('size_system','US'),tag('size_type','regular'),tag('gender',product.gender),tag('age_group','adult'),tag('material',product.composition),tag('custom_label_0','FW26'),
   shipping
  ].join('')+'</item>';
  });
 });
 return `<?xml version="1.0" encoding="UTF-8"?>\n<rss xmlns:g="http://base.google.com/ns/1.0" version="2.0"><channel><title>After Hours Agenda — Shop</title><link>${escape(origin)}/shop/</link><description>Current After Hours Agenda collection</description>${items.join('')}</channel></rss>\n`;
}
/**
 * OpenAI product feed (ChatGPT shopping), OpenAI format as JSON Lines: one row
 * per size, required fields plus variant grouping. Search only; checkout in
 * ChatGPT needs a separate integration. The same file supports a hosted URL
 * or SFTP after the store configures its chosen method in Business Hub.
 */
export function openAiFeedJsonl(list,origin){
 return list.flatMap(product=>product.variants.map(variant=>JSON.stringify({
  item_id:variant.id,
  title:`${product.title} — ${product.color} — ${variant.size}`,
  description:product.description,
  url:`${origin}/shop/${product.slug}/?size=${encodeURIComponent(variant.size)}`,
  brand:'After Hours Agenda',
  seller_name:'After Hours Agenda',
  seller_url:origin,
  store_country:'US',
  target_countries:['US'],
  image_url:origin+product.gallery[0].feedImage,
  additional_image_urls:product.gallery.slice(1).map(shot=>origin+shot.feedImage),
  availability:'in_stock',
  price:`${product.price.toFixed(2)} USD`,
  is_eligible_search:true,
  is_eligible_checkout:false,
  accepts_returns:true,
  return_policy:RETURN_POLICY.merchantReturnLink,
  return_deadline_in_days:RETURN_POLICY.merchantReturnDays,
  group_id:merchantGroupId(product),
  listing_has_variations:true,
  variant_dict:{color:product.color,size:variant.size},
  color:product.color,
  size:variant.size,
  gender:product.gender,
  material:product.composition,
 }))).join('\n')+'\n';
}
/**
 * Gzip that is byte-identical on every build machine: Node writes no timestamp,
 * and the header's OS byte (macOS 19, Linux 3) is pinned to 3 so a local build
 * reproduces Netlify's artifact digest.
 */
export const gzipFeed=(text)=>{const out=gzipSync(Buffer.from(text),{level:9});out[9]=3;return out;};

export async function writeFeeds(dist,origin){
 await mkdir(new URL('feeds/',dist),{recursive:true});
 // Drops not yet open to everyone, and products off sale, stay out.
 const listed=releasedProducts(onSale(products));
 await writeFile(new URL('feeds/google.xml',dist),feedXml(listed,origin,'google'));
 await writeFile(new URL('feeds/meta.xml',dist),feedXml(listed,origin,'meta'));
 await writeFile(new URL('feeds/openai.jsonl.gz',dist),gzipFeed(openAiFeedJsonl(listed,origin)));
 await writeFile(new URL('_redirects',dist),'/feeds/meta /feeds/meta.xml 200\n/feeds/meta/ /feeds/meta.xml 200\n');
}
