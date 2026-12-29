#!/usr/bin/env bash
# ============================================================
# 申请 / 续期 Let's Encrypt 证书（webroot 模式，不停 nginx）
#
# 主体：云南尊界科技有限公司
# 备案域：zunjiegroup.com
# 覆盖：api.zunjiegroup.com + platformx.zunjiegroup.com
#
# 为什么不含根域和 www：
#   根域 / www 保留给公司现有官网，若解析不在本机，ACME 验证必然失败。
#   只签真正指向本机的两个子域，互不干扰。
#
# 首次执行前置条件：
#   1. 两条子域 A 记录都已指向本机公网 IP
#   2. 80 端口已放行（云厂商安全组 + 本机防火墙）
#   3. nginx 已加载含 acme-challenge 的配置
# ============================================================
set -euo pipefail

DOMAIN="${DOMAIN:-zunjiegroup.com}"
ACME_EMAIL="${ACME_EMAIL:-ops@zunjiegroup.com}"
WEBROOT="/var/www/certbot"
API_HOST="api.${DOMAIN}"
SITE_HOST="platformx.${DOMAIN}"

mkdir -p "$WEBROOT/.well-known/acme-challenge"

echo "==> 解析检查"
for host in "$API_HOST" "$SITE_HOST"; do
  resolved="$(getent hosts "$host" | awk '{print $1}' | head -1 || true)"
  echo "    $host → ${resolved:-未解析}"
  [[ -n "$resolved" ]] || { echo "解析不存在，先配 DNS 再执行"; exit 1; }
done

echo "==> 申请证书：$API_HOST, $SITE_HOST"
certbot certonly \
  --webroot -w "$WEBROOT" \
  -d "$API_HOST" \
  -d "$SITE_HOST" \
  --cert-name "$API_HOST" \
  --email "$ACME_EMAIL" \
  --agree-tos \
  --no-eff-email \
  --keep-until-expiring

echo "==> 校验 nginx 配置并热加载"
nginx -t
systemctl reload nginx

echo "==> 续期由 certbot.timer 自动完成，确认已启用："
systemctl list-timers certbot.timer --no-pager || true

echo "==> 当前证书信息"
certbot certificates --cert-name "$API_HOST" || true
