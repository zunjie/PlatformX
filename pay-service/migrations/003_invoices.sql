-- ============================================================
-- PlatformX 发票台账（增值税专用发票 / 普通发票）
--
-- 口径：定价含税，一般纳税人，信息技术服务 6%。
--   gross_cents = net_cents + tax_cents（严格相等，由 pay-service/src/tax.js 保证）
--
-- 设计要点：
--   1. 不写进 orders。支付流水必须不可变，发票状态会反复流转（待开/已开/红冲），
--      混在一起会污染对账。
--   2. 红票以 origin_invoice_id 指向蓝票，金额严格等于对应退款金额。
--   3. 开票动作由财务在服务商后台完成，本表只做台账与状态同步。
--      服务商确定后，只需在 provider / provider_ref 上补字段，不改结构。
--
-- 执行方式：云数据库控制台逐条执行（不支持多语句）。
-- ============================================================

-- ------------------------------------------------------------
-- 1. 退款申请补两个税额字段：退款成功即锁定红票金额
-- ------------------------------------------------------------

ALTER TABLE public.refund_requests
  ADD COLUMN IF NOT EXISTS red_net_cents integer,
  ADD COLUMN IF NOT EXISTS red_tax_cents integer;

COMMENT ON COLUMN public.refund_requests.red_net_cents IS '对应红字发票不含税金额（分）';
COMMENT ON COLUMN public.refund_requests.red_tax_cents IS '对应红字发票税额（分），与 red_net_cents 相加等于退款金额';

-- ------------------------------------------------------------
-- 2. 发票台账
-- ------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.invoices (
  id                bigserial PRIMARY KEY,
  invoice_no        text UNIQUE,                        -- 发票号码，开出后回填
  order_no          text NOT NULL,
  user_id           uuid NOT NULL,

  kind              text NOT NULL DEFAULT 'blue'
                    CONSTRAINT invoices_kind_chk CHECK (kind IN ('blue', 'red')),
  origin_invoice_id bigint REFERENCES public.invoices (id),
  refund_request_no text,                               -- 红票必填，指向退款申请

  title_type        text NOT NULL DEFAULT 'personal'
                    CONSTRAINT invoices_title_type_chk CHECK (title_type IN ('personal', 'company')),
  title             text NOT NULL,
  tax_no            text,                               -- 纳税人识别号，企业抬头必填
  address_phone     text,
  bank_account      text,
  email             text,

  gross_cents       integer NOT NULL CHECK (gross_cents > 0),
  net_cents         integer NOT NULL CHECK (net_cents >= 0),
  tax_cents         integer NOT NULL CHECK (tax_cents >= 0),
  tax_rate          numeric(5, 4) NOT NULL DEFAULT 0.0600,
  CONSTRAINT invoices_amount_chk CHECK (net_cents + tax_cents = gross_cents),

  status            text NOT NULL DEFAULT 'pending'
                    CONSTRAINT invoices_status_chk CHECK (status IN ('pending', 'issued', 'failed', 'voided')),
  provider          text,                               -- 百望云 / 航天信息 / 全电直连
  provider_ref      text,                               -- 服务商流水号
  fail_reason       text,

  issued_at         timestamptz,
  remark            text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE  public.invoices IS '发票台账：蓝票与红票，一条记录一张票';
COMMENT ON COLUMN public.invoices.kind IS 'blue=蓝字发票，red=红字发票（退款冲减）';
COMMENT ON COLUMN public.invoices.gross_cents IS '价税合计（分），等于订单/退款金额';

-- 同一订单同一类型只能有一张有效蓝票，防止重复开票
CREATE UNIQUE INDEX IF NOT EXISTS invoices_blue_uidx
  ON public.invoices (order_no)
  WHERE kind = 'blue' AND status <> 'voided';

-- 同一退款申请只能有一张红票
CREATE UNIQUE INDEX IF NOT EXISTS invoices_red_uidx
  ON public.invoices (refund_request_no)
  WHERE kind = 'red' AND refund_request_no IS NOT NULL;

CREATE INDEX IF NOT EXISTS invoices_order_idx   ON public.invoices (order_no);
CREATE INDEX IF NOT EXISTS invoices_user_idx    ON public.invoices (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS invoices_status_idx  ON public.invoices (status, created_at DESC);
CREATE INDEX IF NOT EXISTS invoices_issued_idx  ON public.invoices (issued_at DESC)
  WHERE status = 'issued';

-- ------------------------------------------------------------
-- 3. 权限：用户只能看自己的发票，写入只走 service_role
-- ------------------------------------------------------------

ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS invoices_own_select ON public.invoices;
CREATE POLICY invoices_own_select ON public.invoices
  FOR SELECT
  TO authenticated
  USING (user_id = auth.uid());

-- 用户不能自建发票。开票申请走 RPC，由服务端校验订单归属与金额。
REVOKE ALL ON public.invoices FROM anon, authenticated;
GRANT SELECT ON public.invoices TO authenticated;
GRANT ALL ON public.invoices TO service_role;

REVOKE ALL ON SEQUENCE public.invoices_id_seq FROM anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.invoices_id_seq TO service_role;

-- ------------------------------------------------------------
-- 4. 校验：金额自洽 + 红票不得超过对应退款
-- ------------------------------------------------------------

DO $$
DECLARE
  bad integer;
BEGIN
  SELECT count(*) INTO bad FROM public.invoices WHERE net_cents + tax_cents <> gross_cents;
  IF bad > 0 THEN
    RAISE EXCEPTION '发票金额不自洽记录数：%', bad;
  END IF;

  SELECT count(*) INTO bad
    FROM public.invoices i
    JOIN public.refund_requests r ON r.request_no = i.refund_request_no
   WHERE i.kind = 'red' AND i.gross_cents > r.refund_cents;
  IF bad > 0 THEN
    RAISE EXCEPTION '红票金额超过退款金额的记录数：%', bad;
  END IF;

  RAISE NOTICE 'invoices 表校验通过';
END $$;

-- ------------------------------------------------------------
-- 回滚
-- ------------------------------------------------------------
-- DROP TABLE IF EXISTS public.invoices;
-- ALTER TABLE public.refund_requests DROP COLUMN IF EXISTS red_net_cents, DROP COLUMN IF EXISTS red_tax_cents;
