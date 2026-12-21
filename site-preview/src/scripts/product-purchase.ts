// Product forms do not belong on the bag or payment page. Keep the handler
// in the initial product entry, independent of the optional gallery tools.
import { query, queryAll } from "./dom";
import { activeCatalogue, readCart, writeCart, updateCartLinks, count, MAX_QUANTITY, readyForCheckout, disable } from "./cart";

function bumpCount() {
  queryAll<HTMLElement>(document, "[data-cart-count]").forEach((node) => { node.classList.remove("is-bumped"); void node.offsetWidth; node.classList.add("is-bumped"); });
}

function initAddForms() {
  queryAll<HTMLFormElement>(document, "[data-cart-form]").forEach((form) => {
    const variants = queryAll<HTMLInputElement>(form, "[data-cart-variant]");
    // A sole available option is information, not a decision the shopper needs
    // to repeat. Apparel with several fits remains intentionally unselected.
    // The change event lets tracking record the piece as viewed and the wallets
    // start, whichever module's DOMContentLoaded work ran first.
    if (variants.length === 1 && !variants[0]!.checked) { variants[0]!.checked = true; variants[0]!.dispatchEvent(new Event("change", { bubbles: true })); }
    const status = query<HTMLElement>(form, "[data-cart-add-status]");
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const buyNow = (event as SubmitEvent).submitter?.hasAttribute("data-buy-now") ?? false;
      const selected = query<HTMLInputElement>(form, "[data-cart-variant]:checked");
      const quantity = Number(query<HTMLInputElement>(form, "[data-cart-quantity]")?.value);
      if (!selected) {
        if (status) status.textContent = "Choose a size before adding this piece.";
        query<HTMLElement>(form, "[data-cart-variant]")?.focus();
        return;
      }
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
        if (status) status.textContent = "Choose a quantity from 1 to 10.";
        return;
      }
      const catalogue = activeCatalogue();
      const item = catalogue.find((entry) => entry.id === selected.value);
      if (!item) { if (status) status.textContent = "This size is unavailable. Refresh and try again."; return; }
      const current = readCart(catalogue);
      const previous = current.find((line) => line.variationId === item.id);
      const available = MAX_QUANTITY - (previous?.quantity || 0);
      if (available < 1) { if (status) status.textContent = "This size already has the maximum quantity in your bag."; return; }
      const next = previous
        ? current.map((line) => line.variationId === item.id ? { ...line, quantity: line.quantity + Math.min(quantity, available) } : line)
        : [...current, { ...item, variationId: item.id, quantity: Math.min(quantity, available) }];
      writeCart(next);
      updateCartLinks(next);
      bumpCount();
      document.dispatchEvent(new CustomEvent("aha:cart-added", { detail: { id: item.id, name: item.title, size: item.size, color: item.color, price: item.priceCents / 100, quantity: Math.min(quantity, available) } }));
      if (status) {
        const link = document.createElement("a");
        link.href = "/checkout/";
        link.textContent = "View bag and checkout";
        status.replaceChildren(`${item.title}, ${item.size}, added. `, link, ".");
      }
      const added = Math.min(quantity, available);
      // Buy now goes straight to checkout, where the browser can fill in saved details.
      if (buyNow) { query<HTMLAnchorElement>(document, "[data-cart-link]")!.click(); return; }
      document.dispatchEvent(new CustomEvent("aha:bag-added", { detail: { title: item.title, size: item.size, image: item.image, added, lineCents: item.priceCents * added, items: count(next), subtotalCents: next.reduce((sum, line) => sum + line.priceCents * line.quantity, 0) } }));
    });
    // A partially loaded form must not present a submit button that silently
    // fails. The entry runs before optional early-access tools apply their locks.
    status?.replaceChildren();
    disable(form, "[type=submit]", false);
  });
}

initAddForms();

document.addEventListener("click", event => {
  if (event.target instanceof Element && event.target.closest('a[href="/checkout/"]') && !readyForCheckout()) event.preventDefault();
});
