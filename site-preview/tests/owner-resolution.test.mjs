import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {reliabilitySchema} from './helpers/reliability-schema.mjs';
import {createNetlifyRepository} from '../server/fulfillment/repository.mjs';
import {createFulfillmentService} from '../server/fulfillment/service.mjs';
import {listOrders,orderFlags} from '../server/admin/orders.mjs';
import {orderProblems} from '../server/operations/report.mjs';
import {runTracking} from '../server/orders/tracking.mjs';

const NAME='20261208060000_owner_received_orders';
const migration=await readFile(new URL(`../netlify/database/migrations/${NAME}/migration.sql`,import.meta.url),'utf8');
const orders=['local-failed','local-hoodie','local-beanie'];
const payments=orders.map(x=>`${x}-payment`),checkouts=orders.map(x=>`${x}-checkout`),providers=['local-provider-hoodie','local-provider-beanie'];
const hash=x=>createHash('sha256').update(x).digest('hex');
let index=0;
const identifiers=[...orders,...payments,...checkouts,...providers];
const fixture=migration.replace(/'[a-f0-9]{64}'/g,()=>`'${hash(identifiers[index++])}'`);
assert.equal(index,11);
const config={enabled:'true',locationId:'local-location',startAt:'2020-01-01'};
const forbidden=()=>assert.fail('resolution must not send mail, create shipments, or charge');
async function setup(t,{seed=true}={}) {
 const pg=new PGlite();t.after(()=>pg.close());
 await reliabilitySchema(pg);
 // The focused fixture also needs the independent audit migration.
 await pg.exec(await readFile(new URL('../netlify/database/migrations/20261016120000_admin/migration.sql',import.meta.url),'utf8'));
 const db={sql:async(strings,...values)=>(await pg.query(strings.reduce((s,p,i)=>s+(i?`$${i}`:'')+p,''),values)).rows};
 const repo=createNetlifyRepository(db);
 if(seed) for(let i=0;i<3;i++) {
  await pg.query(`INSERT INTO aha_fulfillment_orders(square_order_id,square_payment_id,state,last_error_code,provider_status,apliiq_order_id,attempt_count,submitted_items,created_at)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,'2020-01-01')`,[orders[i],payments[i],i?'shipped':'held',i?null:'payment_terminal',i?'shipped':null,i?providers[i-1]:null,i?1:0,i?'[{"sku":"local","quantity":1,"title":"Local piece"}]':'[]']);
  await pg.query(`INSERT INTO aha_checkout_sessions(checkout_id,token_sha256,state,cart_json,shipping_address_json,order_payload_json,subtotal_cents,shipping_cents,tax_cents,total_cents,square_order_id,square_payment_id,order_idempotency_key,expires_at,last_error_code)
   VALUES($1,$1,$2,'[]','{}','{}',100,0,0,100,$3,$4,$1,now(),$5)`,[checkouts[i],i?'completed':'failed',orders[i],i?payments[i]:null,i?null:'payment_failed']);
  if(i) await pg.query(`INSERT INTO aha_order_financials(square_order_id,square_payment_id,payment_state) VALUES($1,$2,'COMPLETED')`,[orders[i],payments[i]]);
 }
 // Finished synthetic checkout recovery obligations are not pending source work.
 await pg.exec('UPDATE aha_fulfillment_square_events SET processed_at=now()');
 const service=(payment={id:payments[0],order_id:orders[0],status:'FAILED',location_id:'local-location',amount_money:{amount:100,currency:'USD'}})=>createFulfillmentService({repository:repo,
  square:{getPayment:async()=>payment,getOrder:async()=>({id:payment.order_id,location_id:'local-location'}),updateShipment:forbidden},
  apliiq:{listOrders:async()=>providers.map((id,i)=>({OrderId:id,StoreSystemOrderId:orders[i+1],Status:'cancelled',SN:[]})),createOrder:forbidden},
  notifications:{enqueueConfirmation:forbidden,enqueueShipment:forbidden},config});
 return {pg,db,repo,service};
}

test('both migration paths match and contain no raw customer identifiers',async()=>{
 assert.equal(migration,await readFile(new URL(`../../netlify/database/migrations/${NAME}/migration.sql`,import.meta.url),'utf8'));
 assert.notEqual(fixture,migration);
});

test('three exact records resolve atomically; replays and scheduled work cannot revive them',async t=>{
 const {pg,db,repo,service}=await setup(t);
 const paidBefore=await repo.getOrder(orders[1]);
 await pg.exec(fixture);
 const failed=await repo.getOrder(orders[0]);
 assert.equal(failed.state,'ignored');assert.equal(failed.last_error_code,null);
 for(const id of orders.slice(1)) {
  const row=await repo.getOrder(id);
  assert.equal(row.state,'shipped');assert.ok(row.delivered_at);assert.equal(row.customer_progress_rank,50);
  assert.deepEqual(orderFlags(row),[]);
  assert.deepEqual(await service().receiveApliiqFulfillment({providerOrderId:row.apliiq_order_id}),{outcome:'already_known',state:'delivered'});
 }
 const paidAfter=await repo.getOrder(orders[1]);
 for(const key of Object.keys(paidBefore).filter(k=>!['delivered_at','customer_progress_rank','updated_at'].includes(k))) assert.deepEqual(paidAfter[key],paidBefore[key],key);
 assert.equal((await listOrders(db)).some(row=>row.squareOrderId===orders[0]),false);
 assert.deepEqual(await orderProblems(db),[]);
 assert.deepEqual(await repo.attentionRows(),[]);
 const snapshot=(await pg.query('SELECT * FROM aha_fulfillment_orders ORDER BY square_order_id')).rows;
 await pg.exec(fixture);
 assert.deepEqual((await pg.query('SELECT * FROM aha_fulfillment_orders ORDER BY square_order_id')).rows,snapshot);
 assert.equal((await pg.query('SELECT * FROM aha_admin_audit')).rows.length,3);
 assert.equal((await pg.query("SELECT * FROM aha_order_milestones WHERE evidence='owner_confirmation'")).rows.length,2);
 // A completely new webhook ID and unrelated pending work cannot unresolve it.
 await repo.ingestSquareEvent({eventId:'new-replay',paymentId:payments[0]});
 await repo.ingestSquareEvent({eventId:'unrelated',paymentId:'unrelated-payment'});
 assert.deepEqual(await service().processSquareEvent('new-replay'),{outcome:'ignored',code:'resolved_failed_checkout'});
 assert.deepEqual(await repo.getOrder(orders[0]),failed);
 assert.equal(await repo.claimForSubmission(orders[0]),null);
 assert.deepEqual(await repo.listQueued(),[]);assert.deepEqual(await repo.listUncertain(),[]);
 assert.equal((await pg.query('SELECT * FROM aha_order_notifications')).rows.length,0);
 // Receipt stops obsolete carrier polling without falsifying carrier scans.
 await pg.query(`INSERT INTO aha_shipment_tracking(square_order_id,tracking_number,carrier,items) VALUES($1,'local-tracking','USPS','[{"sku":"local","quantity":1}]')`,[orders[1]]);
 const result=await runTracking({db,env:{get:k=>k==='AHA_TRACKING_ENABLED'?'true':'test-key'},fetchImpl:forbidden});
 assert.equal(result.processed,0);
});

test('changed evidence and audit failures roll back every record',async t=>{
 const cases=[
  ['wrong failed payment',"UPDATE aha_fulfillment_orders SET square_payment_id='other' WHERE square_order_id='local-failed'"],
  ['failed checkout completed',"UPDATE aha_checkout_sessions SET state='completed' WHERE square_order_id='local-failed'"],
  ['provider submission',"UPDATE aha_fulfillment_orders SET attempt_count=1 WHERE square_order_id='local-failed'"],
  ['pending source event',"INSERT INTO aha_fulfillment_square_events(square_event_id,square_payment_id) VALUES('pending','local-failed-payment')"],
  ['refund',"UPDATE aha_order_financials SET refund_state='pending',refund_pending_cents=100 WHERE square_order_id='local-beanie'"],
  ['missing paid record',"DELETE FROM aha_fulfillment_orders WHERE square_order_id='local-beanie'"],
  ['audit rejected','ALTER TABLE aha_admin_audit ADD CONSTRAINT reject_resolution CHECK(false)']
 ];
 for(const [name,change] of cases) await t.test(name,async child=>{
  const {pg}=await setup(child);await pg.exec(change);
  const before=(await pg.query('SELECT * FROM aha_fulfillment_orders ORDER BY square_order_id')).rows;
  await assert.rejects(pg.exec(fixture));
  assert.deepEqual((await pg.query('SELECT * FROM aha_fulfillment_orders ORDER BY square_order_id')).rows,before);
  assert.equal((await pg.query('SELECT * FROM aha_admin_audit')).rows.length,0);
  assert.equal((await pg.query('SELECT * FROM aha_order_milestones')).rows.length,0);
 });
});

test('resolved failure suppression requires the exact audit and unchanged failed evidence',async t=>{
 for(const [name,change] of [
  ['no audit',"DELETE FROM aha_admin_audit WHERE target='local-failed'"],
  ['new provider',"UPDATE aha_fulfillment_orders SET apliiq_order_id='new-provider' WHERE square_order_id='local-failed'"],
  ['completed checkout',"UPDATE aha_checkout_sessions SET state='completed' WHERE square_order_id='local-failed'"],
  ['financial dispute',"INSERT INTO aha_order_financials(square_order_id,square_payment_id,payment_state,dispute_state) VALUES('local-failed','local-failed-payment','FAILED','open')"]
 ]) await t.test(name,async child=>{
  const {pg,repo}=await setup(child);await pg.exec(fixture);await pg.exec(change);
  assert.equal(await repo.canIgnoreResolvedFailedCheckout({squareOrderId:orders[0],squarePaymentId:payments[0],amount:100,currency:'USD'}),false);
 });
 const {pg,repo,db}=await setup(t);await pg.exec(fixture);
 assert.equal(await repo.canIgnoreResolvedFailedCheckout({squareOrderId:orders[0],squarePaymentId:'new-payment',amount:100,currency:'USD'}),false);
 assert.equal(await repo.canIgnoreResolvedFailedCheckout({squareOrderId:orders[0],squarePaymentId:payments[0],amount:101,currency:'USD'}),false);
 await pg.query("UPDATE aha_order_financials SET dispute_state='open' WHERE square_order_id=$1",[orders[1]]);
 assert.ok((await listOrders(db)).find(row=>row.squareOrderId===orders[1]).flags.some(flag=>flag.code==='dispute'));
});

test('fresh environments without historical orders are unchanged',async t=>{
 const {pg}=await setup(t,{seed:false});await pg.exec(fixture);
 assert.equal((await pg.query('SELECT * FROM aha_admin_audit')).rows.length,0);
});


test('a new payment on a resolved checkout raises attention without production or mail',async t=>{
 const {pg,repo,service}=await setup(t);await pg.exec(fixture);
 const result=await service({id:'new-payment',order_id:orders[0],status:'COMPLETED',location_id:'local-location',amount_money:{amount:100,currency:'USD'}}).processSquarePayment('new-payment');
 assert.deepEqual(result,{outcome:'attention',code:'resolved_checkout_changed'});
 const row=await repo.getOrder(orders[0]);assert.equal(row.state,'attention');
 assert.equal(row.attempt_count,0);assert.equal(row.apliiq_order_id,null);
 assert.equal((await pg.query('SELECT * FROM aha_order_notifications')).rows.length,0);
});
