#!/usr/bin/env bash
# ============================================================
# PlatformX pay-service 首次部署脚本（Ubuntu 22.04 / Debian 12）
# 幂等：可重复执行，不会删数据
#
# 主体：云南尊界科技有限公司   备案域：zunjiegroup.com
# 主站：platformx.zunjiegroup.com   接口：api.zunjiegroup.com
#
# 用法：
#   sudo DOMAIN=zunjiegroup.com ACME_EMAIL=ops@zunjiegroup.com ./ops/deploy.sh
# ============================================================
set -euo pipefail

DOMAIN="${DOMAIN:-zunjiegroup.com}"
ACME_EMAIL="${ACME_EMAIL:-ops@zunjiegroup.com}"
API_HOST="api.${DOMAIN}"
SITE_HOST="platformx.${DOMAIN}"
APP_DIR="/opt/platformx/pay-service"
CONF_DIR="/etc/platformx-pay"
WWW_DIR="/var/www/platformx"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

log() { echo -e "\033[36m==>\033[0m $*"; }
die() { echo -e "\033[31m错误:\033[0m $*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "请用 root 或 sudo 执行"

# ---------- 1. 依赖 ----------
log "安装依赖（nginx / certbot / node）"
if ! command -v nginx >/dev/null; then
  apt-get update -qq
  apt-get install -y -qq nginx certbot python3-certbot-nginx rsync curl
fi
if ! command -v node >/dev/null; then
  apt-get install -y -qq nodejs npm
fi
NODE_BIN="$(command -v node)"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[[ "$NODE_MAJOR" -ge 20 ]] || die "需要 Node 20+，当前 $("node -v")"
log "Node: $("node -v") 路径: $NODE_BIN"

# ---------- 2. 运行用户与目录 ----------
log "创建运行用户与目录"
id -u pay >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin pay

mkdir -p "$APP_DIR" "$CONF_DIR" "$WWW_DIR" /var/www/certbot
chown -R root:root "$CONF_DIR"
chmod 750 "$CONF_DIR"

# ---------- 3. 同步代码 ----------
log "同步代码到 $APP_DIR"
rsync -a --exclude node_modules --exclude .env --exclude .git \
  "$SRC_DIR"/ "$APP_DIR"/
chown -R root:pay "$APP_DIR"
chmod -R o-rwx "$APP_DIR"

# ---------- 4. 环境变量 ----------
if [[ ! -f "$CONF_DIR/pay.env" ]]; then
  log "生成 $CONF_DIR/pay.env（从模板），请随后填写密钥后再启动"
  sed -e "s#^PUBLIC_BASE_URL=.*#PUBLIC_BASE_URL=https://${API_HOST}#" \
      -e "s#^ALLOWED_ORIGIN=.*#ALLOWED_ORIGIN=https://${SITE_HOST}#" \
      "$APP_DIR/.env.example" > "$CONF_DIR/pay.env"
  chmod 600 "$CONF_DIR/pay.env"
  echo
  echo "  ⚠️  请编辑 $CONF_DIR/pay.env 填入商户号、密钥路径、DB_SERVICE_KEY"
  echo "      并把证书文件放到 $CONF_DIR/ 下，权限 600、属主 root:pay"
  echo
else
  log "$CONF_DIR/pay.env 已存在，跳过"
fi
chown root:pay "$CONF_DIR"/*.pem 2>/dev/null || true
chmod 640 "$CONF_DIR"/*.pem 2>/dev/null || true

# ---------- 5. TLS 证书 ----------
if [[ ! -f "/etc/letsencrypt/live/${API_HOST}/fullchain.pem" ]]; then
  log "证书不存在，尝试申请（需域名已解析、80 端口已放行）"
  mkdir -p /var/www/certbot/.well-known/acme-challenge

  # 先放一份临时配置，让 80 端口能响应 ACME 验证
  cat > /etc/nginx/sites-available/platformx-bootstrap <<EOF
server {
    listen 80;
    server_name ${API_HOST} ${SITE_HOST};
    location /.well-known/acme-challenge/ { root /var/www/certbot; }
    location / { return 200 'bootstrap'; }
}
EOF
  ln -sf /etc/nginx/sites-available/platformx-bootstrap /etc/nginx/sites-enabled/platformx-bootstrap
  rm -f /etc/nginx/sites-enabled/default
  nginx -t && systemctl reload nginx

  certbot certonly --webroot -w /var/www/certbot \
    -d "$API_HOST" -d "$SITE_HOST" --cert-name "$API_HOST" \
    --email "$ACME_EMAIL" --agree-tos --no-eff-email --keep-until-expiring \
    || die "证书申请失败，请检查 DNS 解析与 80 端口"

  rm -f /etc/nginx/sites-enabled/platformx-bootstrap
else
  log "证书已存在，跳过申请"
fi

# ---------- 6. Nginx ----------
log "安装 nginx 配置"
install -m 644 "$APP_DIR/ops/nginx.zunjiegroup.conf" /etc/nginx/conf.d/platformx.conf
nginx -t || die "nginx 配置有误"
systemctl reload nginx

# ---------- 7. systemd ----------
log "安装 systemd 服务"
sed "s#^ExecStart=.*#ExecStart=${NODE_BIN} src/index.js#" \
  "$APP_DIR/ops/pay-service.service" > /etc/systemd/system/pay-service.service
systemctl daemon-reload
systemctl enable pay-service

if grep -q '^DB_SERVICE_KEY=$' "$CONF_DIR/pay.env" 2>/dev/null; then
  log "pay.env 尚未填写，暂不启动服务"
else
  log "启动服务"
  systemctl restart pay-service
  sleep 1.5
  curl -fsS http://127.0.0.1:8787/healthz && echo
  systemctl --no-pager --lines=20 status pay-service || true
fi

# ---------- 8. 防火墙 ----------
if command -v ufw >/dev/null && ufw status | grep -q active; then
  log "放行 80/443"
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
fi

log "完成。回调地址（填到商户平台）："
echo "  微信：https://${API_HOST}/api/pay/notify/wechat"
echo "  支付宝：https://${API_HOST}/api/pay/notify/alipay"
echo
echo "  主站：https://${SITE_HOST}"
echo "  自检：ssh 到本机后 curl -s http://127.0.0.1:8787/healthz"
echo "  日志：journalctl -u pay-service -f"
