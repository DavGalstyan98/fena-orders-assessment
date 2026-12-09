-- Fix: an UPDATE that moves a line to another order (order_id changes) re-checked only the new
-- order, leaving the old one with totals that no longer match its lines. Re-check both orders.
-- The per-order check moves into its own function; the trigger function stays the entry point.
CREATE FUNCTION check_order_totals_match_lines(target_order_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  o orders%ROWTYPE;
  line_count integer;
  lines_subtotal bigint;
  lines_discount bigint;
  lines_vat bigint;
  lines_total bigint;
BEGIN
  SELECT * INTO o FROM orders WHERE id = target_order_id;
  IF NOT FOUND THEN
    RETURN; -- order row itself is gone; nothing to reconcile
  END IF;

  SELECT count(*), coalesce(sum(line_subtotal_minor), 0), coalesce(sum(line_discount_minor), 0),
         coalesce(sum(line_vat_minor), 0), coalesce(sum(line_total_minor), 0)
    INTO line_count, lines_subtotal, lines_discount, lines_vat, lines_total
    FROM order_lines WHERE order_id = target_order_id;

  IF line_count = 0 THEN
    RAISE EXCEPTION 'order % has no lines', target_order_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_have_lines';
  END IF;

  IF (o.subtotal_minor, o.discount_minor, o.vat_minor, o.total_minor)
     IS DISTINCT FROM (lines_subtotal, lines_discount, lines_vat, lines_total) THEN
    RAISE EXCEPTION 'order % totals do not match the sum of its lines', target_order_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_totals_match_lines';
  END IF;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION assert_order_totals_match_lines() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'orders' THEN
    PERFORM check_order_totals_match_lines(NEW.id);
  ELSIF TG_OP = 'INSERT' THEN
    PERFORM check_order_totals_match_lines(NEW.order_id);
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM check_order_totals_match_lines(OLD.order_id);
  ELSE -- UPDATE of a line: the old and the new order can both be affected
    PERFORM check_order_totals_match_lines(OLD.order_id);
    IF NEW.order_id IS DISTINCT FROM OLD.order_id THEN
      PERFORM check_order_totals_match_lines(NEW.order_id);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
