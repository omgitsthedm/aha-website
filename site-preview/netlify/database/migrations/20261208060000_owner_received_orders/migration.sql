-- Exact, owner-authorized resolution. Identifiers stay private; payment and
-- provider history remain intact. No provider calls or outbound mail are made.
DO $resolve$
DECLARE
 migration_name CONSTANT text := '20261208060000_owner_received_orders';
 fingerprints CONSTANT text[] := ARRAY[
  'a0626eaf7faef5da1365ee38143349371964c58798dd4cc1f2cabf9999d59a98',
  '06f32f72da217d1920c500824acbdd96870eba44a38a9ec25c7374cae77496d6',
  '50cc14bdb7f3dcf50e3b297e759bb3df82367ad6bd1e84e77c603c46ec369798'];
 payments CONSTANT text[] := ARRAY[
  'aebfd7e3ed005c62aebe8c6e489837d23129a24436d7e2b5eafb1402b601afbf',
  'fc040272a3223504a45c1af0b7bf66d621360df8cf58699200f332c23c838d6d',
  '1ae84db6faecfbd5d45d5c418f7cc00b6224aea2da6e436f8066d6371e9c4b42'];
 checkouts CONSTANT text[] := ARRAY[
  'd6b907ff8331261d5cefb7ebd1ba1a2ab658850c7bb0b3ca6276ce81b5c0d43c',
  '3591bdba22d1f698cf3b1d0a1e47a98c581f83c85382dd57f1a8aa24ea655fd2',
  '80466f5941cdb21144628733c322b44c5be1c8fc781c5ce76c469512895bed37'];
 providers CONSTANT text[] := ARRAY[NULL,
  '71fa167492cb11ae12434ae136ac807e5fbf7f319abc09ae30dd5195bad65ff4',
  '779681a2b338dcfae7823974cbd17170d82b47878de3c985489144567d420bfb'];
 f aha_fulfillment_orders%ROWTYPE;
 s aha_checkout_sessions%ROWTYPE;
 i integer;
 found_count integer;
BEGIN
 SELECT count(*) INTO found_count FROM aha_fulfillment_orders
 WHERE encode(sha256(convert_to(square_order_id,'UTF8')),'hex')=ANY(fingerprints);
 IF found_count=0 THEN RETURN; END IF;
 IF found_count<>3 THEN RAISE EXCEPTION 'Owner resolution: incomplete target set; nothing changed'; END IF;
 FOR i IN 1..3 LOOP
  SELECT * INTO STRICT f FROM aha_fulfillment_orders
   WHERE encode(sha256(convert_to(square_order_id,'UTF8')),'hex')=fingerprints[i] FOR UPDATE;
  SELECT * INTO STRICT s FROM aha_checkout_sessions WHERE square_order_id=f.square_order_id FOR UPDATE;
  IF (encode(sha256(convert_to(f.square_payment_id,'UTF8')),'hex')=payments[i]
   AND encode(sha256(convert_to(s.checkout_id,'UTF8')),'hex')=checkouts[i]
   AND NOT EXISTS(SELECT 1 FROM aha_support_cases WHERE order_reference=f.square_order_id AND state<>'resolved')
  ) IS NOT TRUE THEN RAISE EXCEPTION 'Owner resolution: target is not eligible; nothing changed'; END IF;
  IF EXISTS(SELECT 1 FROM aha_admin_audit WHERE target=f.square_order_id
   AND action='order.owner_resolved' AND detail_json->>'migration'=migration_name) THEN
   IF (i=1 AND f.state='ignored' AND f.provider_status='resolved_failed_checkout' AND f.last_error_code IS NULL)
    OR (i>1 AND f.state='shipped' AND f.delivered_at IS NOT NULL AND f.customer_progress_rank>=50) THEN
    CONTINUE;
   END IF;
   RAISE EXCEPTION 'Owner resolution: previously resolved target changed; nothing changed';
  END IF;
  IF i=1 THEN
   IF (f.state='held' AND f.last_error_code='payment_terminal' AND f.provider_status IS NULL
    AND s.state='failed' AND s.last_error_code='payment_failed' AND s.square_payment_id IS NULL
    AND f.apliiq_order_id IS NULL AND f.square_fulfillment_uid IS NULL AND f.payment_created_at IS NULL
    AND f.attempt_count=0 AND f.claimed_at IS NULL AND f.submitted_items='[]'::jsonb
    AND f.apliiq_payload='{}'::jsonb AND f.payload_sha256 IS NULL
    AND f.tracking='[]'::jsonb AND f.shipped_line_quantities='{}'::jsonb
    AND NOT EXISTS(SELECT 1 FROM aha_order_financials WHERE square_order_id=f.square_order_id)
    AND NOT EXISTS(SELECT 1 FROM aha_fulfillment_events WHERE square_order_id=f.square_order_id)
    AND NOT EXISTS(SELECT 1 FROM aha_fulfillment_square_events WHERE square_payment_id=f.square_payment_id AND processed_at IS NULL)
    AND NOT EXISTS(SELECT 1 FROM aha_commerce_events WHERE resource_id IN (f.square_order_id,f.square_payment_id) AND processed_at IS NULL)
   ) IS NOT TRUE THEN RAISE EXCEPTION 'Owner resolution: failed checkout is not eligible; nothing changed'; END IF;
   UPDATE aha_fulfillment_orders SET state='ignored',last_error_code=NULL,
    provider_status='resolved_failed_checkout',updated_at=now() WHERE square_order_id=f.square_order_id;
  ELSE
   IF (f.state='shipped' AND f.provider_status='shipped' AND f.last_error_code IS NULL
    AND f.attempt_count=1 AND f.delivered_at IS NULL AND NOT f.customer_change_hold
    AND encode(sha256(convert_to(f.apliiq_order_id,'UTF8')),'hex')=providers[i]
    AND s.state='completed' AND s.square_payment_id=f.square_payment_id
    AND EXISTS(SELECT 1 FROM aha_order_financials p WHERE p.square_order_id=f.square_order_id
     AND p.square_payment_id=f.square_payment_id AND p.payment_state='COMPLETED'
     AND p.refund_state='none' AND p.refunded_cents=0 AND p.refund_pending_cents=0
     AND NOT p.refund_failed AND p.dispute_state='none' AND p.cancellation_state='none')
   ) IS NOT TRUE THEN RAISE EXCEPTION 'Owner resolution: received order is not eligible; nothing changed'; END IF;
   UPDATE aha_fulfillment_orders SET delivered_at=now(),customer_progress_rank=GREATEST(customer_progress_rank,50),
    updated_at=now() WHERE square_order_id=f.square_order_id;
   INSERT INTO aha_order_milestones(square_order_id,stage,rank,evidence)
    VALUES(f.square_order_id,'delivered',50,'owner_confirmation');
  END IF;
  INSERT INTO aha_admin_audit(action,target,detail_json) VALUES('order.owner_resolved',f.square_order_id,
   jsonb_build_object('migration',migration_name,'reason',CASE WHEN i=1 THEN 'verified_failed_checkout' ELSE 'owner_confirmed_receipt' END,
    'authorization','explicit_owner_request','squarePaymentId',f.square_payment_id,'checkoutId',s.checkout_id,
    'confirmationObservedAt',now(),'actualDeliveryDateKnown',false,
    'before',to_jsonb(f),'checkoutBefore',jsonb_build_object('state',s.state,'updatedAt',s.updated_at),
    'providerWrites',false,'notificationWrites',false));
 END LOOP;
END
$resolve$;
