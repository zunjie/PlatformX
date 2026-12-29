-- ============================================================
-- 002 退款审批（双人复核）
-- 主体：云南尊界科技有限公司
-- 财务发起 → 另一名财务复核 → 才调渠道退款
-- 逐条执行
-- ============================================================


-- ------------------------------------------------------------
-- 1. 退款申请单
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.refund_requests (
  id                bigserial PRIMARY KEY,
  request_no        text        NOT NULL UNIQUE,
  order_no          text        NOT NULL,
  refund_cents      integer     NOT NULL CHECK (refund_cents > 0),
  reason            text        NOT NULL,
  status            text        NOT NULL DEFAULT 'pending',
  requested_by      text        NOT NULL,
  requested_at      timestamptz NOT NULL DEFAULT now(),
  approved_by       text,
  approved_at       timestamptz,
  reject_reason     text,
  note              text,
  channel           text,
  channel_refund_id text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT refund_requests_status_chk
    CHECK (status IN ('pending', 'approved', 'rejected', 'failed', 'done'))
);


-- ------------------------------------------------------------
-- 2. 索引
-- ------------------------------------------------------------
CREATE INDEX IF NOT EXISTS refund_requests_order_idx
  ON public.refund_requests (order_no);

CREATE INDEX IF NOT EXISTS refund_requests_status_idx
  ON public.refund_requests (status, requested_at DESC);

-- 同一订单同时只能有一笔在途申请，应用层漏判时由数据库兜底
CREATE UNIQUE INDEX IF NOT EXISTS refund_requests_inflight_uidx
  ON public.refund_requests (order_no)
  WHERE status IN ('pending', 'approved');


-- ------------------------------------------------------------
-- 3. 权限：只有服务端能碰
-- ------------------------------------------------------------
ALTER TABLE public.refund_requests ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.refund_requests FROM anon, authenticated;
GRANT ALL ON public.refund_requests TO service_role;

REVOKE ALL ON SEQUENCE public.refund_requests_id_seq FROM anon, authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.refund_requests_id_seq TO service_role;


-- ------------------------------------------------------------
-- 4. 自查：谁能读这张表（应为空，只剩 service_role）
-- ------------------------------------------------------------
-- SELECT grantee, privilege_type
--   FROM information_schema.role_table_grants
--  WHERE table_name = 'refund_requests'
--  ORDER BY grantee, privilege_type;
