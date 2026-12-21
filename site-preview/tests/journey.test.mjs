import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {recordProgress,supplierMilestone,progressStillDue,observeSupplier} from '../server/orders/lifecycle.mjs';
import {createFulfillmentService} from '../server/fulfillment/service.mjs';
import {listOrders,overview} from '../server/admin/orders.mjs';
import {runCommerceMonitor} from '../server/operations/commerce.mjs';
import {quantitiesDelivered,trackerObservation,applyTracker,runTracking} from '../server/orders/tracking.mjs';
import {handleOrderRequest} from '../server/orders/requests.mjs';
import {expectedFromSupplier,expectedShipTime,productionDeadline} from '../server/orders/deadlines.mjs';
import {orderStatusUrl,stageFor,handleOrderStatus} from '../server/orders/status.mjs';
import {createNetlifyRepository} from '../server/fulfillment/repository.mjs';
import {renderShipment,renderProgress} from '../server/notifications/templates.mjs';
import {reviewRequestCandidates,stillDue} from '../server/notifications/customer-emails.mjs';
import {createNotificationRepository} from '../server/notifications/repository.mjs';
import {createNotificationService} from '../server/notifications/service.mjs';
const env={get:key=>key==='AHA_ORDER_LINK_SECRET'?'local-test-only-secret-at-least-32':undefined};
const id='JOURNEY_ORDER_001';
async function fixture(t,state='submitted_reconciled') {
  const pg=new PGlite();t.after(()=>pg.close());
  const dir=new URL('../netlify/database/migrations/',import.meta.url);
  for(const name of (await readdir(dir)).filter(n=>n>='20261015').sort()) await pg.exec(await readFile(new URL(`${name}/migration.sql`,dir),'utf8'));
  const db={sql:async(strings,...values)=>(await pg.query(strings.reduce((s,p,i)=>s+(i?`$${i}`:'')+p,''),values)).rows};
  await db.sql`INSERT INTO aha_fulfillment_orders(square_order_id,state,customer_email,submitted_items,apliiq_payload)
    VALUES(${id},${state},'buyer@example.com','[{"sku":"SKU1","quantity":2,"title":"Hoodie","size":"XL"}]','{"order_number":"AHA-TEST"}')`;
  return {db,pg};
}
test('supplier milestone requires explicit production and never invents production from acceptance',()=>{
  const record={state:'submitted_reconciled'};
  assert.equal(supplierMilestone(record,{Status:'Preparing to Release'}),'accepted');
  assert.equal(supplierMilestone(record,{Status:'In Production'}),'creating');
  assert.equal(supplierMilestone(record,{Status:'Ready To Ship'}),'ready');
  assert.equal(supplierMilestone(record,{Status:'On Hold'}),'delayed');
  assert.equal(supplierMilestone(record,{Status:'garbled'}),null);
  assert.equal(supplierMilestone({...record,state:'shipped'},{Status:'In Production'}),null);
});
test('progress observation and email are atomic, deduplicated and never go backwards',async t=>{
  const {db}=await fixture(t);
  await recordProgress(db,env,id,'creating');await recordProgress(db,env,id,'creating');await recordProgress(db,env,id,'accepted');
  const mail=await db.sql`SELECT kind,payload_json FROM aha_order_notifications`;
  assert.equal(mail.length,1);assert.equal(mail[0].payload_json.stage,'creating');
  assert.equal((await db.sql`SELECT * FROM aha_order_milestones`).length,1);
});
test('refund suppresses new progress mail',async t=>{
  const {db}=await fixture(t);
  await db.sql`INSERT INTO aha_order_financials(square_order_id,square_payment_id,payment_state,refund_state) VALUES(${id},'P','COMPLETED','refunded')`;
  await recordProgress(db,env,id,'creating');assert.equal((await db.sql`SELECT * FROM aha_order_notifications`).length,0);
});
test('partial shipment email names included and remaining pieces and escapes markup',()=>{
  const rendered=renderShipment({orderNumber:'AHA-1',items:[{title:'<hoodie>',size:'XL',quantity:1}],remainingItems:[{title:'Beanie',quantity:1}],trackingNumber:'123'});
  assert.match(rendered.text,/In this parcel:\n1 × <hoodie> \/ XL/);assert.match(rendered.text,/Still being prepared:\n1 × Beanie/);
  assert.match(rendered.html,/&lt;hoodie&gt;/);assert.match(renderProgress({stage:'creating',orderNumber:'1'}).text,/confirmed/);
});
test('delivery requires all purchased quantities and actual delivered scans',()=>{
  assert.equal(quantitiesDelivered([{sku:'x',quantity:2}],[{status:'delivered',delivered_at:'2026-01-01',items:[{sku:'x',quantity:1}]}]),false);
  assert.equal(quantitiesDelivered([{sku:'x',quantity:1}],[{status:'delivered',delivered_at:'2026-01-01',items:[{sku:'wrong',quantity:10}]}]),false);
  const row={tracking_number:'TRACK',carrier:'UPS'};
  assert.throws(()=>trackerObservation({mode:'test',id:'trk_x',tracking_code:'TRACK'},row));
  assert.throws(()=>trackerObservation({mode:'production',id:'trk_x',tracking_code:'OTHER'},row));
  assert.equal(trackerObservation({mode:'production',id:'trk_x',tracking_code:'TRACK',carrier:'UPS',status:'delivered',updated_at:new Date().toISOString()},row).deliveredAt,null);
});
test('two parcels become delivered once, stale carrier status cannot reverse delivery',async t=>{
  const {db}=await fixture(t,'shipped');
  for(const number of ['T1','T2']) await db.sql`INSERT INTO aha_shipment_tracking(square_order_id,tracking_number,carrier,items) VALUES(${id},${number},'UPS','[{"sku":"SKU1","quantity":1}]')`;
  const event=number=>({id:`trk_${number}`,tracking_code:number,carrier:'UPS',mode:'production',status:'delivered',updated_at:new Date().toISOString(),tracking_details:[{status:'delivered',datetime:new Date(Date.now()-60000).toISOString()}]});
  const row=number=>({square_order_id:id,tracking_number:number,carrier:'UPS'});
  await applyTracker(db,env,row('T1'),event('T1'));assert.equal((await db.sql`SELECT delivered_at FROM aha_fulfillment_orders`)[0].delivered_at,null);
  await applyTracker(db,env,row('T2'),event('T2'));await applyTracker(db,env,row('T2'),event('T2'));
  assert.ok((await db.sql`SELECT delivered_at FROM aha_fulfillment_orders`)[0].delivered_at);
  assert.equal((await db.sql`SELECT * FROM aha_order_notifications WHERE kind='order_progress'`).length,1);
  await applyTracker(db,env,row('T2'),{...event('T2'),status:'in_transit',updated_at:new Date(Date.now()-120000).toISOString()});
  assert.equal((await db.sql`SELECT status FROM aha_shipment_tracking WHERE tracking_number='T2'`)[0].status,'delivered');
});
test('tracking cannot call a paid service without enabled credentials',async t=>{
  const {db}=await fixture(t);
  const result=await runTracking({db,env,fetchImpl:()=>{throw new Error('must not call provider');}});
  assert.equal(result.configured,false);
});
test('private customer cancellation persists once and prevents supplier submission',async t=>{
  const {db}=await fixture(t,'queued');
  await db.sql`INSERT INTO aha_checkout_sessions(checkout_id,token_sha256,state,cart_json,shipping_address_json,order_payload_json,subtotal_cents,shipping_cents,tax_cents,total_cents,order_idempotency_key,expires_at,square_order_id)
    VALUES('checkout-test','x','completed','[]','{"email":"buyer@example.com"}','{}',100,0,0,100,'journey-key',now(),${id})`;
  const signed=new URL(orderStatusUrl(id,env));const body={o:id,k:signed.searchParams.get('k'),type:'cancel',requestId:'11111111-1111-4111-8111-111111111111',message:'Please cancel this order before production.'};
  const request=(payload=body)=>new Request('https://afterhoursagenda.com/api/orders/request',{method:'POST',headers:{origin:'https://afterhoursagenda.com','content-type':'application/json','x-aha-order':'1'},body:JSON.stringify(payload)});
  assert.equal((await handleOrderRequest(request({...body,k:'wrong'}),{db,env})).status,404);
  assert.equal((await handleOrderRequest(request(),{db,env})).status,202);
  assert.equal((await handleOrderRequest(request(),{db,env})).status,202);
  assert.equal((await db.sql`SELECT * FROM aha_support_cases`).length,1);
  assert.equal(await createNetlifyRepository(db).claimForSubmission(id),null);
});
test('reviews preserve the free tracking schedule and wait for delivery when tracking is active',async t=>{
  const {db}=await fixture(t,'shipped');
  await db.sql`UPDATE aha_email_programs SET started_at=now()-interval '60 days'`;
  await db.sql`INSERT INTO aha_order_notifications(dedupe_key,kind,recipient,payload_json,state,provider_message_id,sent_at) VALUES(${id+':order_shipped:T'},'order_shipped','buyer@example.com','{}','sent','mail-test',now()-interval '30 days')`;
  assert.equal((await reviewRequestCandidates(db)).length,1);
  assert.equal((await reviewRequestCandidates(db,20,true)).length,1); // Legacy parcel without item evidence.
  await db.sql`INSERT INTO aha_shipment_tracking(square_order_id,tracking_number,carrier,items) VALUES(${id},'T','UPS','[{"sku":"SKU1","quantity":2}]')`;
  assert.equal((await reviewRequestCandidates(db,20,true)).length,0);
  assert.equal(await stillDue(db,{kind:'review_request',dedupe_key:id+':review_request'},true),false);
  await db.sql`UPDATE aha_fulfillment_orders SET delivered_at=now()-interval '2 days' WHERE square_order_id=${id}`;
  assert.equal((await reviewRequestCandidates(db,20,true)).length,0);
  await db.sql`UPDATE aha_fulfillment_orders SET delivered_at=now()-interval '11 days' WHERE square_order_id=${id}`;
  assert.equal((await reviewRequestCandidates(db,20,true)).length,1);
  assert.equal(await stillDue(db,{kind:'review_request',dedupe_key:id+':review_request'},true),true);
  assert.equal(stageFor({state:'shipped',delivered_at:new Date()}),'delivered');
});

test('carrier registration budget remains a hard ceiling and transport errors retain retryable work',async t=>{
  const {db}=await fixture(t,'shipped');
  for(const number of ['B1','B2']) await db.sql`INSERT INTO aha_shipment_tracking(square_order_id,tracking_number,carrier,items) VALUES(${id},${number},'UPS','[{"sku":"SKU1","quantity":1}]')`;
  let calls=0;
  const configured={get:key=>({AHA_TRACKING_ENABLED:'true',AHA_EASYPOST_API_KEY:'test-only',AHA_TRACKING_MONTHLY_LIMIT:'1'})[key]};
  await runTracking({db,env:configured,fetchImpl:async()=>{calls++;return new Response('{}',{status:503});}});
  assert.equal(calls,1);
  assert.equal((await db.sql`SELECT registrations FROM aha_tracking_budgets`)[0].registrations,1);
  const rows=await db.sql`SELECT last_error_code FROM aha_shipment_tracking ORDER BY tracking_number`;
  assert.equal(rows[0].last_error_code,'tracking_http_503');assert.equal(rows[1].last_error_code,'tracking_registration_review');
});

test('stored delivery recovers after Square completion and after progress enqueue fails',async t=>{
  const {db}=await fixture(t,'ready_to_ship');
  await db.sql`INSERT INTO aha_shipment_tracking(square_order_id,tracking_number,carrier,items) VALUES(${id},'RECOVER','UPS','[{"sku":"SKU1","quantity":2}]')`;
  const row={square_order_id:id,tracking_number:'RECOVER',carrier:'UPS'};
  const tracker={id:'trk_recover',tracking_code:'RECOVER',carrier:'UPS',mode:'production',status:'delivered',updated_at:new Date().toISOString(),tracking_details:[{status:'delivered',datetime:new Date(Date.now()-60000).toISOString()}]};
  await applyTracker(db,env,row,tracker);
  assert.equal((await db.sql`SELECT delivered_at FROM aha_fulfillment_orders`)[0].delivered_at,null);
  await db.sql`UPDATE aha_fulfillment_orders SET state='shipped' WHERE square_order_id=${id}`;
  const interrupted={sql:async(parts,...values)=>{
    if(parts.join('').includes('WITH candidate AS')) throw new Error('simulated enqueue interruption');
    return db.sql(parts,...values);
  }};
  await assert.rejects(runTracking({db:interrupted,env}),/simulated enqueue interruption/);
  assert.ok((await db.sql`SELECT delivered_at FROM aha_fulfillment_orders`)[0].delivered_at);
  assert.equal((await db.sql`SELECT * FROM aha_order_notifications`).length,0);
  await runTracking({db,env,fetchImpl:()=>{throw new Error('no paid call needed');}});
  await runTracking({db,env});
  assert.equal((await db.sql`SELECT * FROM aha_order_notifications WHERE kind='order_progress'`).length,1);
});

test('queued progress is skipped after financial changes and newer stages',async t=>{
  const {db}=await fixture(t);
  let sends=0;
  const service=createNotificationService({repository:createNotificationRepository(db),gateway:{send:async()=>{sends++;return{id:'mail'};}},
    config:{enabled:true,apiKey:'test',from:'test',replyTo:'test'},progressDue:row=>progressStillDue(db,row)});
  await db.sql`INSERT INTO aha_order_financials(square_order_id,square_payment_id,payment_state) VALUES(${id},'P','COMPLETED')`;
  for(const field of ['refund_state','cancellation_state','dispute_state']) {
    await recordProgress(db,env,id,'creating');
    if(field==='refund_state') await db.sql`UPDATE aha_order_financials SET refund_state='refunded'`;
    if(field==='cancellation_state') await db.sql`UPDATE aha_order_financials SET cancellation_state='requested'`;
    if(field==='dispute_state') await db.sql`UPDATE aha_order_financials SET dispute_state='open'`;
    const result=await service.dispatch();assert.equal(result.sent,0);
    assert.equal((await db.sql`SELECT last_error_code FROM aha_order_notifications`)[0].last_error_code,'progress_no_longer_due');
    await db.sql`DELETE FROM aha_order_notifications`;await db.sql`DELETE FROM aha_order_milestones`;
    await db.sql`UPDATE aha_order_financials SET refund_state='none',cancellation_state='none',dispute_state='none'`;
  }
  await recordProgress(db,env,id,'creating');await recordProgress(db,env,id,'ready');
  await service.dispatch();assert.equal(sends,1);
});

async function submittedOrder(t) {
  const { db } = await fixture(t);
  const provider = { OrderId: 'SUPPLIER1', StoreSystemOrderId: id };
  const sent = [], alerts = [], mutations = [];
  const configured = {get: key => env.get(key) ?? ({
    AHA_FULFILLMENT_START_AT: '2025-01-01T00:00:00Z', AHA_OWNER_EMAIL: 'owner@example.com', AHA_TRACKING_ENABLED: 'false',
  }[key]) ?? 'true'};
  await db.sql`INSERT INTO aha_checkout_sessions (checkout_id,token_sha256,state,currency,cart_json,shipping_address_json,order_payload_json,
      subtotal_cents,shipping_cents,tax_cents,total_cents,order_idempotency_key,expires_at,square_order_id,square_payment_id)
    VALUES (${id},${id},'completed','USD','[]','{}','{}',5800,0,0,5800,${id},now(),${id},'P')`;
  await db.sql`UPDATE aha_fulfillment_square_events SET processed_at=now() WHERE square_payment_id='P'`;
  await db.sql`INSERT INTO aha_order_financials(square_order_id,square_payment_id,payment_state) VALUES(${id},'P','COMPLETED')`;
  await db.sql`UPDATE aha_fulfillment_orders SET apliiq_order_id=${provider.OrderId}, payment_created_at=now()`;
  const repository = createNetlifyRepository(db);
  const block = name => async () => { mutations.push(name); throw new Error('unexpected operation'); };
  const service = createFulfillmentService({
    repository, config: {enabled:'true'},
    observeProvider:(order, source) => observeSupplier(db, configured, order, source),
    square:{updateShipment:block('shipment'),refundPayment:block('refund')},
    apliiq:{listOrders:async () => [provider],createOrder:block('submission')},
  });
  const notification = createNotificationService({
    repository:createNotificationRepository(db),
    gateway:{ send:async message => {
      sent.push(message.idempotencyKey.split(':').at(-1));
      return {id:'message-' + sent.length};
    } },
    config:{enabled:true,apiKey:'test',from:'test',replyTo:'test'},
    progressDue:row => progressStillDue(db,row),
  });
  const emit = async (status, poll = false) => {
    provider.Status = status;
    if (poll) await service.runScheduled();
    else await service.receiveApliiqFulfillment({providerOrderId:id});
  };
  const dispatch = async () => { await notification.dispatch(); await notification.dispatch(); };
  const report = () => runCommerceMonitor({db,env:configured,mailer:{
    send:async message => { alerts.push(message.subject); return {id:'local-alert'}; },
  }});
  const status = async () => (await handleOrderStatus(new Request(orderStatusUrl(id,env)),{db, env})).json();
  t.after(() => assert.deepEqual(mutations,[]));
  return {db,repository,emit,dispatch,report,status,sent,alerts,provider};
}

for (const [status, stage, poll] of [['Cancelled','In Production',true],['Canceled','Ready To Ship',false],['Attention','New',false]]) {
  test('supplier '+status+' blocks stale progress and calls for review once',async t=>{
    const x = await submittedOrder(t);
    await x.emit(stage); await x.emit(status,poll); await x.emit(status,poll);
    assert.equal((await x.status()).stage,'review');
    assert.deepEqual((await x.report()).problems,[{code:'fulfillment_attention',count:1}]);
    await x.report(); assert.equal(x.alerts.length,1);
    const [order] = await listOrders(x.db);
    assert.equal(order.flags[0].code,'attention');
    if(status!=='Attention') assert.match(order.flags[0].message,/Square refund separately/);
    await x.dispatch();
    assert.deepEqual(x.sent,status==='Attention'?[]:['delayed']);
    const [payment] = await x.db.sql`SELECT payment_state,refund_state FROM aha_order_financials`;
    assert.deepEqual(payment,{payment_state:'COMPLETED',refund_state:'none'});
    assert.equal((await x.repository.listUncertain()).length,0);
  });
}

for (const [pause, next, resumed] of [[' On Hold ','In Production','creating'],['Payment Pending','Ready To Ship','ready'],['Failed','In Production','creating']]) {
  test('supplier '+pause+' stays under review until a verified '+next+' update',async t=>{
    const x=await submittedOrder(t);
    await x.emit('In Production');
    const [first]=await x.db.sql`SELECT * FROM aha_order_notifications WHERE kind='order_progress'`;
    await x.emit(pause,true); await x.emit(pause);
    await x.emit(''); await x.emit('Unsupported status',true);
    assert.equal(await progressStillDue(x.db,first),false);
    assert.equal((await x.status()).stage,'review');
    assert.equal((await overview(x.db)).ordersNeedingAttention,1);
    assert.equal((await listOrders(x.db))[0].flags[0].code,'supplier_paused');
    assert.equal((await x.repository.attentionRows()).length,1);
    assert.equal((await x.repository.listUncertain()).length,1);
    await x.dispatch();
    assert.deepEqual(x.sent,['delayed']);
    await x.db.sql`UPDATE aha_order_notifications SET created_at=now()-interval '1 hour' WHERE id=${first.id}`;
    assert.deepEqual((await x.report()).problems,[{code:'fulfillment_attention',count:1}]);
    const [parked]=await x.db.sql`SELECT attempt_count,state FROM aha_order_notifications WHERE id=${first.id}`;
    assert.deepEqual(parked,{attempt_count:0,state:'pending'});
    await x.emit(next,true); await x.emit(next,true);
    await x.dispatch();
    assert.deepEqual(x.sent,['delayed',resumed]);
    assert.equal((await x.status()).stage,resumed);
    assert.equal((await overview(x.db)).ordersNeedingAttention,0);
    assert.deepEqual((await x.report()).problems,[]);
  });
}

test('brief pause resolved before dispatch sends only the verified current stage',async t=>{
  const x=await submittedOrder(t);
  await x.emit('New'); await x.emit('On Hold'); await x.emit('In Production',true);
  await x.dispatch();
  assert.deepEqual(x.sent,['creating']);
  await x.emit('On Hold'); await x.emit('In Production'); await x.dispatch();
  assert.deepEqual(x.sent,['creating']);
});

test('a refund during a supplier pause suppresses the delayed and parked messages',async t=>{
  const x=await submittedOrder(t);
  await x.emit('New'); await x.emit('On Hold');
  await x.db.sql`UPDATE aha_order_financials SET refund_state='refunded'`;
  await x.dispatch(); await x.emit('In Production',true); await x.dispatch();
  assert.deepEqual(x.sent,[]);
  assert.equal((await x.status()).stage,'refunded');
});

test('a date-only supplier promise covers the whole day in either supported notation',()=>{
  const end='2026-12-17T23:59:59.999Z';
  assert.equal(expectedShipTime('12/17/2026'),end);
  assert.equal(expectedShipTime('2026-12-17'),end);
  assert.equal(expectedShipTime('12/7/2026'),'2026-12-07T23:59:59.999Z');
  assert.equal(expectedShipTime('2026-12-17T11:42:00-07:00'),'2026-12-17T18:42:00.000Z');
  assert.equal(expectedShipTime(new Date(end)),end);
  assert.equal(expectedFromSupplier({ExpectedShipDate:' ',ExpectedDate:'2026-12-17'}),end);
  for (const bad of [null,'',undefined,'2/30/2026','2026-02-30','bad date',new Date(NaN)]) assert.equal(expectedShipTime(bad),null);
  assert.equal(productionDeadline(null),null);
  const provider = {Status:'In Production',ExpectedShipDate:'2026-12-17'};
  const record = {state:'submitted_reconciled'};
  assert.equal(supplierMilestone(record,provider,Date.parse(end)),'creating');
  assert.equal(supplierMilestone(record,provider,Date.parse(end)+1),'delayed');
});

test('a missed ship date parks a queued positive update and recovery clears the delay without another order',async t=>{
  const x=await submittedOrder(t);
  const future=new Date(Date.now()+86400000*8).toISOString().slice(0,10);
  x.provider.ExpectedShipDate=future;
  await x.emit('In Production');
  const [creating] = await x.db.sql`SELECT * FROM aha_order_notifications WHERE kind='order_progress'`;
  assert.equal(await progressStillDue(x.db,creating),true);
  x.provider.ExpectedShipDate='2001-02-03';
  await x.emit('In Production',true);
  await x.emit('In Production');
  assert.equal((await x.status()).stage,'delayed');
  assert.equal(await progressStillDue(x.db,creating),false);
  const [row] = await x.db.sql`SELECT provider_expected_at FROM aha_fulfillment_orders WHERE square_order_id=${id}`;
  assert.equal(new Date(row.provider_expected_at).toISOString(),'2001-02-03T23:59:59.999Z');
  await x.dispatch();
  assert.deepEqual(x.sent,['delayed']);
  x.provider.ExpectedShipDate=future;
  await x.emit('Ready To Ship',true);
  assert.equal((await x.status()).stage,'ready');
  await x.dispatch();
  assert.deepEqual(x.sent,['delayed','ready']);
});

test('an expired production window stays visible without a status and never overrides a final result',async t=>{
  const x=await submittedOrder(t);
  await x.emit('In Production');
  const [item]=await x.db.sql`SELECT * FROM aha_order_notifications WHERE kind='order_progress'`;
  await x.db.sql`UPDATE aha_fulfillment_orders SET provider_expected_at=NULL,provider_status=NULL,payment_created_at=now()-interval '60 days'`;
  assert.equal((await x.status()).stage,'delayed');
  assert.equal(await progressStillDue(x.db,item),false);
  for (const [patch,expected] of [
    [{refund_state:'refunded'},'refunded'],[{cancellation_state:'cancelled'},'cancelled'],
    [{dispute_state:'open'},'review'],[{provider_status:'On Hold'},'review'],
    [{state:'shipped_partial'},'partial'],[{state:'shipped'},'shipped'],
    [{state:'shipped',delivered_at:new Date()},'delivered'],
  ]) assert.equal(stageFor({state:'submitted_accepted',provider_expected_at:'2001-02-03',...patch}),expected);
});

test('a newer date or refund cancels an unsent delay notice',async t=>{
  const x=await submittedOrder(t);
  x.provider.ExpectedShipDate='2001-02-03';
  await x.emit('In Production');
  const [late]=await x.db.sql`SELECT * FROM aha_order_notifications WHERE kind='order_progress'`;
  assert.equal(await progressStillDue(x.db,late),true);
  x.provider.ExpectedShipDate=new Date(Date.now()+86400000*8).toISOString();
  await x.emit('In Production');
  assert.equal((await x.status()).stage,'creating');
  assert.equal(await progressStillDue(x.db,late),false);
  await x.db.sql`UPDATE aha_order_financials SET refund_state='refunded'`;
  await x.dispatch();
  assert.deepEqual(x.sent,[]);
  assert.equal((await x.status()).stage,'refunded');
});
