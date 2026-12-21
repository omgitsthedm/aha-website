import plan from '../../src/data/delivery.json' with {type:'json'};
// The same approved calendar used in customer estimates, interpreted in UTC.
export function productionDeadline(paidAt) {
  if (paidAt == null) return null;
  const day=new Date(paidAt); if(!Number.isFinite(day.getTime())) return null;
  day.setUTCHours(23,59,59,999);
  for(let left=plan.productionBusinessDays[1];left>0;) {
    day.setUTCDate(day.getUTCDate()+1);
    if(day.getUTCDay()%6!==0 && !plan.closedDates.includes(day.toISOString().slice(0,10))) left--;
  }
  return day.toISOString();
}

// A date without a time means the entire UTC calendar day. Parse the two
// supplier formats without the server's local timezone or JS date rollover.
export function expectedShipTime(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const raw = value.trim();
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
  const iso = us ? `${us[3]}-${us[1].padStart(2,'0')}-${us[2].padStart(2,'0')}` : raw;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(iso);
  const stamp = new Date(dateOnly ? iso + 'T23:59:59.999Z' : iso);
  if (!Number.isFinite(stamp.getTime())) return null;
  const result = stamp.toISOString();
  return dateOnly && !result.startsWith(iso) ? null : result;
}

export function expectedFromSupplier(order) {
  return expectedShipTime(order?.ExpectedShipDate) ?? expectedShipTime(order?.ExpectedDate);
}
