import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {merchantGroupId, merchantGroupName} from '../server/catalog/merchant-groups.mjs';
import {feedXml} from '../scripts/feeds.mjs';

const products=JSON.parse(await readFile(new URL('../src/data/products.json',import.meta.url),'utf8'));
const legacyYikes=Object.freeze([
 ['yikes-crewneck',52,['XS','S','M','L','XL','2XL','3XL']],
 ['yikes-cropped-hoodie',55,['XS','S','M','L','XL','2XL']],
]);
function unique(values,label){assert.equal(new Set(values).size,values.length,`${label} must be unique`);}
function xmlEscape(value){return String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&apos;');}

test('approved catalog records are expansion-safe and keep garment and campaign assets separate',async()=>{
 assert.ok(Array.isArray(products)&&products.length>0);
 unique(products.map(product=>product.slug),'product slugs');
 unique(products.map(product=>product.squareItemId),'Square item IDs');
 const variantIds=[];const supplierSkus=[];
 for(const product of products){
  assert.match(product.slug,/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert.match(product.title,/\S/);assert.match(product.color,/\S/);assert.equal(product.currency,'USD');
  assert.match(product.feed?.googleProductCategory??'',/\S/);assert.match(product.feed?.productType??'',/\S/);
  assert.ok(Number.isFinite(product.price)&&product.price>0);
  assert.ok(Array.isArray(product.variants)&&product.variants.length>0);
  assert.deepEqual(product.gallery.map(shot=>shot.role).sort(),['back','folded','front','print-detail']);
  assert.ok(['front','back'].includes(product.gallery[0].role),'lead image must show a complete garment');
  assert.equal(product.campaign.length,3);
  for(const shot of product.campaign) if(shot.productSlug){
   const pictured=products.find(piece=>piece.slug===shot.productSlug);
   assert.ok(pictured,`${product.slug}: campaign must name an existing piece`);
   assert.equal(pictured.collection,product.collection,'shared campaign must stay in its collection');
  }
  for(const variant of product.variants){
   assert.match(variant.size,/\S/);assert.match(variant.id,/^[A-Z0-9]{20,30}$/);assert.match(variant.sku,/^APQ-\d+S\d+A1$/);
   variantIds.push(variant.id);supplierSkus.push(variant.sku);
  }
  const html=await readFile(new URL(`../dist/shop/${product.slug}/index.html`,import.meta.url),'utf8');
  assert.ok(!html.includes('square.link'));assert.ok(!html.includes('campaign-'));
  assert.equal((html.match(/<input\b[^>]*\bdata-cart-variant\b/g)||[]).length,product.variants.length);
  assert.ok(html.includes('ProductGroup'));assert.ok(!html.includes('New orders are paused'));
  for(const shot of [...product.gallery,...product.campaign]){
   assert.match(shot.feedImage,/^\/images\//);assert.match(shot.alt,/\S/);
   const image=await readFile(new URL(`../public${shot.feedImage}`,import.meta.url));
   assert.ok(image.includes(Buffer.from('trainedAlgorithmicMedia')));
  }
 }
 unique(variantIds,'Square variation IDs');unique(supplierSkus,'Apliiq SKUs');
});

test('Yikes remains the immutable 13-variant launch baseline',()=>{
 const yikes=products.filter(product=>product.slug.startsWith('yikes-'));
 assert.deepEqual(yikes.map(product=>[product.slug,product.price,product.variants.map(variant=>variant.size)]),legacyYikes);
 assert.equal(yikes.flatMap(product=>product.variants).length,13);
 assert.ok(yikes.every(product=>product.color==='Bone'));
});

test('Google and Meta feeds enumerate each approved variant with garment imagery only',async()=>{
 // Products off sale (src/data/off-sale.json) aren't in the built feeds.
 const {onSale}=await import('../server/catalog/off-sale.mjs');
 const variants=onSale(products).flatMap(product=>product.variants.map(variant=>({product,variant})));
 for(const name of ['google.xml','meta.xml']){
  const xml=await readFile(new URL(`../dist/feeds/${name}`,import.meta.url),'utf8');
  assert.equal((xml.match(/<item>/g)||[]).length,variants.length);
  const itemsById=new Map([...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([,item])=>[item.match(/<g:id>([^<]+)<\/g:id>/)[1],item]));
  for(const {product,variant} of variants){
   const item=itemsById.get(variant.id);
   assert.ok(item,variant.id);
   assert.ok(item.includes(`<g:item_group_id>${merchantGroupId(product)}</g:item_group_id>`));
   const originalTitle = `${product.title} — ${product.color} — ${variant.size}`;
   if (name === 'google.xml') {
    const expectedTitle = product.slug === 'insomniac-ss4500-black'
     ? `Black Graphic Hoodie with Back Print — Insomniac — ${variant.size}`
     : originalTitle;
    assert.ok(expectedTitle.length > 0 && expectedTitle.length <= 150);
    assert.doesNotMatch(item, /<g:(?:title|description)>/);
    for (const [field, text] of [['title', expectedTitle], ['description', product.description]]) {
     assert.equal(item.split(`<g:structured_${field}>`).length, 2);
     assert.ok(item.includes(`<g:structured_${field}><g:digital_source_type>trained_algorithmic_media</g:digital_source_type><g:content>${xmlEscape(text)}</g:content></g:structured_${field}>`));
    }
   } else {
    assert.ok(item.includes(`<g:title>${xmlEscape(originalTitle)}</g:title>`));
    assert.ok(item.includes(`<g:description>${xmlEscape(product.description)}</g:description>`));
   }
   assert.ok(item.includes(`<g:color>${product.color}</g:color>`));
   assert.ok(item.includes(`<g:product_type>${xmlEscape(product.feed.productType)}</g:product_type>`));
   assert.ok(item.includes(`<g:size>${variant.size}</g:size>`));
   if (name === 'google.xml') {
     assert.match(item, /<g:min_handling_time>5<\/g:min_handling_time><g:max_handling_time>7<\/g:max_handling_time>/);
     assert.match(item, /<g:min_transit_time>3<\/g:min_transit_time><g:max_transit_time>7<\/g:max_transit_time>/);
   } else {
     assert.doesNotMatch(item, /<g:min_handling_time>/);
   }
  }
  assert.equal((xml.match(/<g:additional_image_link>/g)||[]).length,variants.length*3);
  assert.equal((xml.match(/<g:structured_description>/g)||[]).length,variants.length);
  assert.ok(!xml.includes('campaign-'));assert.ok(!xml.includes('<g:gtin>'));
  assert.equal((xml.match(/<g:availability>in_stock<\/g:availability>/g)||[]).length,name==='google.xml'?variants.length:0);
  assert.equal((xml.match(/<g:availability>in stock<\/g:availability>/g)||[]).length,name==='meta.xml'?variants.length:0);
  assert.equal((xml.match(/<g:quantity_to_sell_on_facebook>10<\/g:quantity_to_sell_on_facebook>/g)||[]).length,name==='meta.xml'?variants.length:0);
  assert.ok(!xml.includes('<g:inventory>'));
  assert.equal((xml.match(/<g:price>0\.00 USD<\/g:price>/g)||[]).length,variants.length);
 }
});

test('Google can identify the actual garment choices and size-specific finished measurements', () => {
  const named = slug => products.find(product => product.slug === slug);
  const black = named('insomniac-ss4500-black');
  const grey = named('insomniac-ss4500-grey-heather');
  const beanie = named('after-hours-agenda-heritage-beanie-sp12-black');
  const redBeanie = named('after-hours-agenda-heritage-beanie-sp12-red');
  const crop = named('yikes-cropped-hoodie');
  const catalog = [black, grey, beanie, redBeanie, crop];
  const listing = (xml, id) => [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)]
    .map(match => match[1]).find(item => item.includes(`<g:id>${id}</g:id>`));
  const xml = feedXml(catalog, 'https://afterhoursagenda.com');
  const dimension = (name, value) => `<g:variant_option><g:name>${name}</g:name><g:value>${value}</g:value></g:variant_option>`;
  const medium = listing(xml, black.variants.find(v => v.size === 'M').id);
  assert.ok(medium.includes(dimension('size', 'M')) && medium.includes(dimension('color', 'Black')));
  assert.ok(medium.includes(`<g:item_group_title>${merchantGroupName(black)}</g:item_group_title>`));
  assert.ok(listing(xml, grey.variants[0].id).includes('<g:item_group_title>Insomniac Hoodie</g:item_group_title>'));
  const cap = listing(xml, beanie.variants[0].id);
  assert.ok(cap.includes(dimension('color', 'Black')));
  assert.doesNotMatch(cap, /<g:name>size<\/g:name>|Chest width/);
  assert.match(cap, /<g:attribute_name>Unfolded height<\/g:attribute_name><g:attribute_value>12 in</);
  const xs = listing(xml, crop.variants.find(v => v.size === 'XS').id);
  assert.match(xs, /<g:attribute_name>Chest width \(laid flat\)<\/g:attribute_name><g:attribute_value>20.75 in</);
  assert.match(xs, /<g:attribute_name>Body length<\/g:attribute_name><g:attribute_value>17.25 in</);
  assert.doesNotMatch(xs, /<g:name>color<\/g:name>/);
  const single = feedXml([{ ...crop, variants: [crop.variants[0]], sizeGuide: [] }], 'https://afterhoursagenda.com');
  assert.doesNotMatch(single, /<g:variant_option>|<g:item_group_title>|<g:product_detail>/);
  assert.doesNotMatch(feedXml(catalog, 'https://afterhoursagenda.com', 'meta'), /<g:variant_option>|<g:product_detail>/);
});

test('the discovery trial links only to existing collections with another active piece', async () => {
 const { collectionLinkFor } = await import('../server/catalog/recommendations.mjs');
 const { onSale } = await import('../server/catalog/off-sale.mjs');
 const routes = new Map([['Mighty Mick’s', 'mighty-micks'], ['The City', 'the-city'], ['Yikes!', 'yikes']]);
 const current = onSale(products);
 for (const product of products) {
  const link = collectionLinkFor(product, products);
  const trial = routes.get(product.collection);
  const eligible = trial && current.includes(product) && current.some(p => p !== product && p.collection === product.collection);
  assert.equal(collectionLinkFor(product, [product]), null);
  if (!eligible) { assert.equal(link, null); continue; }
  assert.equal(link.href, `/shop/${trial}/`);
  assert.ok(link.label.includes(product.collection));
  const target = await readFile(new URL(`../dist${link.href}index.html`, import.meta.url), 'utf8');
  assert.ok(target.includes(`/shop/${product.slug}/`));
 }
});
