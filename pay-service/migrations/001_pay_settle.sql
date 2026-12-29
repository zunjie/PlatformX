-- ============================================================
-- PlatformX pay-service 数据库迁移
-- 执行方式：逐条执行（云数据库控制台不支持多语句）
-- 执行顺序：1 → 2 → 3 → 4 → 5 → 6 → 7
-- 注意：第 7 步会关闭前端的自助入账，必须在「前端改造上线后」再执行。
-- ============================================================


-- ------------------------------------------------------------
-- 1. orders 表扩展
-- ------------------------------------------------------------
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS pay_channel    text,
  ADD COLUMN IF NOT EXISTS prepay_id      text,
  ADD COLUMN IF NOT EXISTS qr_content     text,
  ADD COLUMN IF NOT EXISTS transaction_id text,
  ADD COLUMN IF NOT EXISTS paid_cents     integer,
  ADD COLUMN IF NOT EXISTS expire_at      timestamptz,
  ADD COLUMN IF NOT EXISTS closed_at      timestamptz,
  ADD COLUMN IF NOT EXISTS notify_payload jsonb,
  ADD COLUMN IF NOT EXISTS refund_status  text DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS refunded_cents integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS refund_no      text;


-- ------------------------------------------------------------
-- 2. 索引：幂等靠 transaction_id 唯一约束兜底
-- ------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS orders_no_uidx
  ON public.orders (order_no);

CREATE UNIQUE INDEX IF NOT EXISTS orders_txn_uidx
  ON public.orders (transaction_id)
  WHERE transaction_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS orders_owner_created_idx
  ON public.orders (owner_id, created_at DESC);

CREATE INDEX IF NOT EXISTS orders_pending_expire_idx
  ON public.orders (expire_at)
  WHERE status = 'pending';


-- ------------------------------------------------------------
-- 3. 回填预支付信息（用户身份调用）
--    只允许改自己名下的 pending 订单
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.px_attach_prepay(
  p_order_no text,
  p_channel  text,
  p_prepay_id text,
  p_qr       text,
  p_expire   timestamptz
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  uid text := auth.uid();
BEGIN
  IF uid IS NULL OR uid = 'anon' THEN
    RAISE EXCEPTION 'login_required';
  END IF;

  UPDATE orders
     SET pay_channel = p_channel,
         prepay_id   = p_prepay_id,
         qr_content  = p_qr,
         expire_at   = p_expire,
         updated_at  = now()
   WHERE order_no = p_order_no
     AND owner_id = uid
     AND status = 'pending';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'order_not_updatable';
  END IF;

  RETURN jsonb_build_object('ok', true);
END $$;


-- ------------------------------------------------------------
-- 4. 回调入账（仅 service_role 可调用）
--    幂等 + 金额逐分校验 + 行锁
--    发货逻辑与 px_confirm_pay 保持一致（后续可抽公共函数）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.px_settle_order(
  p_order_no       text,
  p_transaction_id text,
  p_paid_cents     integer,
  p_channel        text,
  p_payload        jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  o    orders;
  uid  text;
  st   user_state;
  per  jsonb;
BEGIN
  SELECT * INTO o FROM orders WHERE order_no = p_order_no FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order_not_found:%', p_order_no;
  END IF;

  -- 已入账：直接返回成功，让渠道停止重试
  IF o.status = 'paid' THEN
    RETURN jsonb_build_object('ok', true, 'duplicated', true, 'order_no', o.order_no);
  END IF;

  IF o.status <> 'pending' THEN
    RAISE EXCEPTION 'order_not_pending:%', o.status;
  END IF;

  -- 金额必须与核价结果逐分一致
  IF o.amount_cents <> p_paid_cents THEN
    RAISE EXCEPTION 'amount_mismatch:expect=%,got=%', o.amount_cents, p_paid_cents;
  END IF;

  UPDATE orders
     SET status         = 'paid',
         paid_at        = now(),
         transaction_id = p_transaction_id,
         paid_cents     = p_paid_cents,
         pay_channel    = p_channel,
         notify_payload = p_payload,
         method         = COALESCE(p_channel, method),
         updated_at     = now()
   WHERE id = o.id;

  uid := o.owner_id;

  INSERT INTO user_state (owner_id) VALUES (uid)
  ON CONFLICT (owner_id) DO NOTHING;

  IF o.kind = 'plan' AND o.plan_id IS NOT NULL THEN
    UPDATE user_state SET plan = o.plan_id, updated_at = now() WHERE owner_id = uid;
  END IF;

  SELECT * INTO st FROM user_state WHERE owner_id = uid FOR UPDATE;

  per := jsonb_build_object(
    'start',   (date_trunc('month', now() AT TIME ZONE 'Asia/Shanghai')) AT TIME ZONE 'Asia/Shanghai',
    'expires', ((date_trunc('month', now() AT TIME ZONE 'Asia/Shanghai')) AT TIME ZONE 'Asia/Shanghai') + interval '1 month',
    'granted', COALESCE((st.credit_period->>'granted')::int, 0) + o.credits,
    'src',     'server'
  );

  UPDATE user_state
     SET credits = credits + o.credits,
         credit_period = per,
         updated_at = now()
   WHERE owner_id = uid
   RETURNING * INTO st;

  IF o.credits > 0 THEN
    INSERT INTO credit_ledger (owner_id, delta, balance_after, reason, order_no)
    VALUES (uid, o.credits, st.credits, o.title || ' 到账（' || o.order_no || '）', o.order_no);
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'order_no', o.order_no,
    'credits', st.credits,
    'plan', st.plan,
    'amount_cents', o.amount_cents
  );
END $$;


-- ------------------------------------------------------------
-- 5. 退款记账（仅 service_role）
--    按退款比例扣回积分，并写负向流水
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.px_mark_refund(
  p_order_no          text,
  p_refund_cents      integer,
  p_refund_no         text,
  p_channel_refund_id text,
  p_reason            text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  o       orders;
  st      user_state;
  deduct  integer;
BEGIN
  SELECT * INTO o FROM orders WHERE order_no = p_order_no FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order_not_found:%', p_order_no;
  END IF;
  IF o.status <> 'paid' THEN
    RAISE EXCEPTION 'order_not_paid:%', o.status;
  END IF;
  IF COALESCE(o.refunded_cents, 0) + p_refund_cents > o.amount_cents THEN
    RAISE EXCEPTION 'over_refund';
  END IF;

  IF p_refund_cents >= o.amount_cents THEN
    deduct := o.credits;
  ELSE
    deduct := floor(o.credits::numeric * p_refund_cents / GREATEST(o.amount_cents, 1))::int;
  END IF;

  UPDATE orders
     SET refunded_cents = COALESCE(refunded_cents, 0) + p_refund_cents,
         refund_status  = CASE
                            WHEN COALESCE(refunded_cents, 0) + p_refund_cents >= amount_cents THEN 'full'
                            ELSE 'partial'
                          END,
         refund_no      = p_refund_no,
         updated_at     = now()
   WHERE id = o.id;

  IF deduct > 0 THEN
    UPDATE user_state
       SET credits = GREATEST(0, credits - deduct),
           updated_at = now()
     WHERE owner_id = o.owner_id
     RETURNING * INTO st;

    INSERT INTO credit_ledger (owner_id, delta, balance_after, reason, order_no)
    VALUES (o.owner_id, -deduct, COALESCE(st.credits, 0),
            '退款扣回 ' || p_refund_no || '（' || COALESCE(p_reason, '') || '）', p_order_no);
  END IF;

  RETURN jsonb_build_object('ok', true, 'deducted', deduct, 'refund_no', p_refund_no);
END $$;


-- ------------------------------------------------------------
-- 6. 超时关单（仅 service_role）
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.px_list_expired_orders(p_limit integer DEFAULT 50)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  result jsonb;
BEGIN
  SELECT COALESCE(jsonb_agg(row_to_json(t)), '[]'::jsonb) INTO result
  FROM (
    SELECT order_no, pay_channel, method
      FROM orders
     WHERE status = 'pending'
       AND (
         expire_at < now()
         OR (expire_at IS NULL AND created_at < now() - interval '30 minutes')
       )
     ORDER BY created_at
     LIMIT COALESCE(p_limit, 50)
  ) t;

  RETURN result;
END $$;


CREATE OR REPLACE FUNCTION public.px_mark_closed(
  p_order_no text,
  p_reason   text DEFAULT 'expired'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  UPDATE orders
     SET status = 'closed',
         closed_at = now(),
         updated_at = now()
   WHERE order_no = p_order_no
     AND status = 'pending';

  RETURN jsonb_build_object('ok', true, 'closed', FOUND);
END $$;


-- ------------------------------------------------------------
-- 7. 权限
-- ------------------------------------------------------------

-- 7.1 orders 开行级安全。
-- 表上此前只收了写权限，没开 RLS，authenticated 可以读到别人的订单。
-- 开 RLS + 只放行本人后，直接查表也只能看到自己的。
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS orders_owner_read ON public.orders;
CREATE POLICY orders_owner_read ON public.orders
  FOR SELECT TO authenticated
  USING (owner_id = auth.uid()::text);

-- 未登录访客完全不该碰订单表
REVOKE SELECT ON public.orders FROM anon;

-- 7.2 函数授权

-- 回填二维码：用户自己调
REVOKE ALL ON FUNCTION public.px_attach_prepay(text, text, text, text, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.px_attach_prepay(text, text, text, text, timestamptz)
  TO authenticated;

-- 入账 / 退款 / 关单：只给服务端
REVOKE ALL ON FUNCTION public.px_settle_order(text, text, integer, text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.px_settle_order(text, text, integer, text, jsonb)
  TO service_role;

REVOKE ALL ON FUNCTION public.px_mark_refund(text, integer, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.px_mark_refund(text, integer, text, text, text)
  TO service_role;

REVOKE ALL ON FUNCTION public.px_list_expired_orders(integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.px_list_expired_orders(integer)
  TO service_role;

REVOKE ALL ON FUNCTION public.px_mark_closed(text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.px_mark_closed(text, text)
  TO service_role;


-- ------------------------------------------------------------
-- 8. 【前端改造上线后再执行】关闭自助入账口
--    ！！执行前确认新前端已发版，否则老页面「我已完成支付」会全部报错
-- ------------------------------------------------------------
-- REVOKE EXECUTE ON FUNCTION public.px_confirm_pay(text, text) FROM anon, authenticated;
