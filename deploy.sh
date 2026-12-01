#!/bin/bash
set -euo pipefail

APP_DIR=/var/www/billing
BRANCH=main
PM2_APP=billing-app
DB_CONTAINER=dev_postgres
BACKUP_DIR="$HOME/db-backups"
# Order assistant speech-to-text (stt-service/install.sh, docs/voice-order/STT_SERVICE.md)
STT_SERVICE=sthm-stt
STT_VENV=/opt/sthm-stt/venv

echo "🚀 Deploying Backend..."

cd "$APP_DIR"

if [[ "$(git branch --show-current)" != "$BRANCH" ]]; then
  echo "❌ Server checkout is not on '$BRANCH'" >&2
  exit 1
fi

echo "📥 Pulling latest changes..."
# After the re-exec below, the commit before the pull comes from the first run
OLD_HEAD=${DEPLOY_OLD_HEAD:-$(git rev-parse HEAD)}
git fetch origin "$BRANCH"
# Fails instead of overwriting manual edits made on the server.
git merge --ff-only "origin/$BRANCH"

# Bash keeps running the old script after git replaces it, so restart with the pulled version.
if [[ "$(git rev-parse HEAD)" != "$OLD_HEAD" && -z "${DEPLOY_REEXEC:-}" ]]; then
  DEPLOY_REEXEC=1 DEPLOY_OLD_HEAD="$OLD_HEAD" exec bash "$APP_DIR/deploy.sh"
fi

echo "📦 Installing dependencies..."
npm ci

echo "🔨 Building NestJS app..."
npx prisma generate
npm run build

echo "💾 Backing up database before migrations..."
(
  umask 077
  mkdir -p "$BACKUP_DIR"
  BACKUP="$BACKUP_DIR/pre-deploy_$(date +%Y-%m-%d_%H-%M-%S).sql.gz"
  docker exec "$DB_CONTAINER" sh -c \
    'exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --no-acl' \
    | gzip > "$BACKUP"
  gzip -t "$BACKUP"
  find "$BACKUP_DIR" -name 'pre-deploy_*.sql.gz' -mtime +14 -delete
  echo "Backup: $BACKUP"
)

echo "🗄️ Applying database migrations..."
npx prisma migrate deploy

echo "🔄 Restarting PM2..."
pm2 restart "$PM2_APP" --update-env

# STT service: installed once by hand (sudo bash stt-service/install.sh); here only updated
# when stt-service/ changed. Never fails the backend deploy — voice falls back to text.
if [[ -x "$STT_VENV/bin/pip" ]]; then
  if ! git diff --quiet "$OLD_HEAD" HEAD -- stt-service/; then
    echo "🎙️ Updating STT service..."
    "$STT_VENV/bin/pip" install --quiet -r stt-service/requirements.txt
    if ! sudo -n /usr/bin/systemctl restart "$STT_SERVICE"; then
      echo "⚠️  Could not restart $STT_SERVICE (sudo rule missing? re-run stt-service/install.sh)" >&2
    fi
  fi
  if curl -fsS --max-time 5 http://127.0.0.1:8090/health > /dev/null; then
    echo "🎙️ STT service is up"
  else
    echo "⚠️  STT service is not answering (still loading, or down: journalctl -u $STT_SERVICE)" >&2
  fi
else
  echo "⚠️  STT service is not installed — voice input answers 503. Run once: sudo bash $APP_DIR/stt-service/install.sh" >&2
fi

# Platform bot (@sthm23_bot, docs/store-registration/PLAN.md): point its webhook at this API.
# Idempotent, so it runs on every deploy; only when the token and the secret are in .env.
# Never fails the deploy: applications are still accepted, the bot just would not answer.
set_platform_webhook() {
  if grep -qE '^TELEGRAM_PLATFORM_BOT_TOKEN=.+' .env && grep -qE '^TELEGRAM_PLATFORM_WEBHOOK_SECRET=.+' .env; then
    echo "🤖 Setting the platform bot webhook..."
    npm run --silent platform-bot:webhook || echo "⚠️  Could not set the platform bot webhook (see the message above)" >&2
  else
    echo "ℹ️  Platform bot is not configured (TELEGRAM_PLATFORM_BOT_TOKEN / TELEGRAM_PLATFORM_WEBHOOK_SECRET missing in .env) — skipped"
  fi
}

echo "🩺 Checking health..."
PORT=$(grep -E '^PORT=' .env | tail -n 1 | cut -d= -f2- | tr -d '"'"'"'\r ')
PORT=${PORT:-3000}
for _ in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:${PORT}/api/health/ready" > /dev/null; then
    set_platform_webhook
    echo "✅ Backend deployment complete!"
    pm2 status "$PM2_APP"
    exit 0
  fi
  sleep 3
done

echo "❌ Health check failed" >&2
pm2 logs "$PM2_APP" --lines 50 --nostream >&2 || true
exit 1