#!/bin/bash
# Cron wrapper for scripts/backup-db.js. Resolves Node the same way
# start-server.sh does (nvm default = Node 22; bare `node` is v18 and
# can't load better-sqlite3).
APP_DIR=/home/1267721.cloudwaysapps.com/yuqqxgzmck/public_html
LOG=$APP_DIR/../private_html/backups/backup.log
mkdir -p "$(dirname "$LOG")"

export NVM_DIR=/home/master/.nvm
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1
NODE=$(nvm which default 2>/dev/null) || NODE=$(command -v node)

cd "$APP_DIR" && "$NODE" scripts/backup-db.js >> "$LOG" 2>&1
