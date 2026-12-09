-- Cross-row financial invariant that a CHECK constraint cannot express:
-- every order has at least one line, and its stored totals equal the sum of its lines.
-- Deferred to commit, so an order and its lines can be inserted in either order within
-- one transaction. Raised as check_violation (23514) with a named constraint so callers
-- can treat it like any other constraint error.
CREATE FUNCTION assert_order_totals_match_lines() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target_order_id uuid;
  o orders%ROWTYPE;
  line_count integer;
  lines_subtotal bigint;
  lines_discount bigint;
  lines_vat bigint;
  lines_total bigint;
BEGIN
  IF TG_TABLE_NAME = 'orders' THEN
    target_order_id := NEW.id;
  ELSIF TG_OP = 'DELETE' THEN
    target_order_id := OLD.order_id;
  ELSE
    target_order_id := NEW.order_id;
  END IF;

  SELECT * INTO o FROM orders WHERE id = target_order_id;
  IF NOT FOUND THEN
    RETURN NULL; -- order row itself is gone; nothing to reconcile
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

  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER orders_totals_match_lines
  AFTER INSERT OR UPDATE OF subtotal_minor, discount_minor, vat_minor, total_minor ON orders
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_order_totals_match_lines();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER order_lines_totals_match_order
  AFTER INSERT OR UPDATE OR DELETE ON order_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_order_totals_match_lines();
