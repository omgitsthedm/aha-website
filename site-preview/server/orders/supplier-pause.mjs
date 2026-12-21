import { expectedFromSupplier, expectedShipTime, productionDeadline } from './deadlines.mjs';

// A supplier pause can clear without a second order. Keep reconciling the
// original submission. A customer payment is a separate Square fact.
// Terminal responses are also unsafe while the final review state is being
// recorded. A transient mail failure must not make them look like production.
export const PAUSED_STATUSES = Object.freeze(["on hold", "payment pending", "failed", "cancelled", "canceled", "attention"]);
export const SUBMITTED_STATES = Object.freeze(["submitted_accepted", "submitted_processed", "submitted_reconciled"]);
const ACTIVE_STATUSES = new Set(["new", "preparing to release", "ready to release", "in production", "ready to ship"]);

export function supplierPaused(row) {
  return SUBMITTED_STATES.includes(row?.state)
    && PAUSED_STATUSES.includes(String(row.provider_status).trim().toLowerCase());
}

// An empty or unfamiliar snapshot is not evidence that a hold cleared.
// Verified tracking takes its own path independently of this status string.
export function observedStatus(row, status) {
  if (supplierPaused(row) && !ACTIVE_STATUSES.has(status) && !PAUSED_STATUSES.includes(status)) {
    return String(row.provider_status).trim().toLowerCase();
  }
  return status;
}

// One decision for the receipt link, account, observation and mail queue.
export function supplierMilestone(record, provider, now = Date.now()) {
  const state = String(provider?.Status ?? '').trim().toLowerCase();
  if (['shipped', 'success'].includes(state) || ['shipped','ready_to_ship','shipped_partial'].includes(record.state)) return null;
  if (state === 'attention') return null;
  if (PAUSED_STATUSES.includes(state)) return 'delayed';
  const deadline = expectedFromSupplier(provider) ?? expectedShipTime(record.provider_expected_at)
    ?? productionDeadline(record.payment_created_at || record.created_at);
  if (deadline && Date.parse(deadline) < now) return 'delayed';
  if (state === 'in production') return 'creating';
  if (state === 'ready to ship') return 'ready';
  if (['new','preparing to release','ready to release'].includes(state)) return 'accepted';
  return null;
}
