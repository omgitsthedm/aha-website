import photographs from './photography.json' with { type: 'json' };
import campaignAlt from './campaign-alt.json' with { type: 'json' };
import type { Product } from './collections';

const photography = photographs as Record<string, { style: string; setting: string; photos: Product['campaign'] }>;
/** The approved website shoot replaces editorial views only. Garment galleries stay exact. */
export function photosFor(product: Product): Product['campaign'] {
  const photos = photography[product.slug]?.photos ?? product.campaign;
  // Bind descriptions to the pictured file. A later reorder or replacement must not inherit a different shot's text.
  return photos.map(shot => {
    const description = (campaignAlt as Record<string, string>)[shot.src];
    return description ? { ...shot, alt: `${description} AI-generated campaign photograph.` } : shot;
  }) as Product['campaign'];
}
export const styleFor = (product: Product) => photography[product.slug]?.style ?? 'everyday';
export const photographedProduct = (product: Product): Product => ({ ...product, campaign: photosFor(product), campaignSetting: photography[product.slug]?.setting ?? product.campaignSetting } as Product);

type CampaignPhoto = { product: Product; shot: Product['campaign'][number] };

/** Keep the editorial sequence and give each landscape two shares of a row of up to three. */
export function campaignRow(photos: readonly CampaignPhoto[]) {
  const looks = photos.map(({ product, shot }) => ({ product, shot, wide: shot.width > shot.height }));
  const wideCount = looks.filter(look => look.wide).length;
  const layout = wideCount === 0 && looks.length === 2 ? 'pair'
    : wideCount === 0 ? 'portrait'
    : wideCount === 1 && looks[2]?.wide ? 'wide-last'
    : 'stack';
  const gaps = (looks.length - 1) * 20;
  const frames = looks.map((look, index) => {
    const full = layout === 'stack' || (layout === 'wide-last' && look.wide) || (layout === 'portrait' && index === 0);
    const phone = full ? 'calc(100vw - 40px)' : 'calc(50vw - 26px)';
    const tablet = full ? '91.2vw' : 'calc(45.6vw - 6px)';
    // The shell tops out at 1440px, with clamp(20px, 4.4vw, 72px) gutters.
    const share = (look.wide ? 2 : 1) / (looks.length + wideCount);
    const capped = Math.ceil((1440 * .912 - gaps) * share);
    const desktop = `calc(${Number((91.2 * share).toFixed(2))}vw - ${Math.floor(gaps * share)}px)`;
    const sizes = `(max-width: 454px) ${phone}, (max-width: 760px) ${tablet}, (min-width: 1440px) ${capped}px, ${desktop}`;
    return { ...look, sizes };
  });
  return { layout, looks: frames };
}
