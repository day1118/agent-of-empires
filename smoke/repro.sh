#!/bin/bash
umask 077
unset XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_RUNTIME_DIR
export HOME=$(mktemp -d) TZ=Australia/Melbourne; cd "$HOME"
c="$HOME/.config/agent-of-empires-dev"; mkdir -p "$c"
{ echo '[acp]'; echo "rate_limit_auto_resume = $1"; cat <<'C'
[session.custom_agents]
"fake" = "node /opt/aoe-preview/agent.mjs"
[session.agent_acp_cmd]
"fake" = "node /opt/aoe-preview/agent.mjs"
C
} > "$c/config.toml"
export FAKE_ACP_DEBUG_LOG=$HOME/fake.log AGENT_OF_EMPIRES_DEBUG=1
a(){ timeout 60 aoe --no-autostart "$@"; }
echo offline-smoke-test | aoe serve --foreground --host 127.0.0.1 --port 8080 --auth=passphrase --passphrase-stdin > serve.log 2>&1 &
until curl -fsS -o /dev/null http://127.0.0.1:8080/api/login/status 2>/dev/null; do sleep 1; done
a add --scratch --tool fake --structured-view --launch --title T || { tail -40 serve.log; exit 1; }
id=$(a list --json | jq -r '[..|objects|select(.title?=="T")|.id][0]')
for i in $(seq 40); do [ "$(a session show $id --json | jq -r .status)" = idle ] && break; sleep 1; [ $i = 40 ] && { tail -40 serve.log; exit 1; }; done
a acp prompt $id 'limit 1m' --after 2s
sleep 10; cat .aoe-preview-limit.json; echo
a acp prompt $id 'sent during limit' --after 3s
for i in $(seq 9); do sleep 20; echo "--- $(date +%T)"; a acp history $id --last 20; a acp scheduled list $id; done
echo "=== agent"; while IFS= read -r l; do t=${l#[}; t=${t%%]*}; echo "$(date -d @${t%???} +%T) ${l#*] }"; done < fake.log | cut -c1-300
echo "=== log"; cat serve.log "$c"/*.log "$c"/logs/* 2>/dev/null | grep -iE "$id|rate|sched|warn|error" | grep -v TRACE | cut -c1-400 | tail -120
