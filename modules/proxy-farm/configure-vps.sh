#!/bin/bash
#
# Configure all VPS instances as SOCKS5 proxies
# and register them with Capy Bridge proxy manager.
#
# This script:
#   1. Reads instance list from ~/.capy-bridge/oracle-instances.json
#   2. SSHs into each and hardens SSH config
#   3. Tests SSH tunnel connectivity
#   4. Registers each as a proxy in Capy Bridge
#

set -e

INSTANCES_FILE="$HOME/.capy-bridge/oracle-instances.json"
BRIDGE_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
ENV_FILE="$BRIDGE_DIR/.env"

echo ""
echo "  ============================================"
echo "  CONFIGURING VPS PROXIES"
echo "  ============================================"
echo ""

if [ ! -f "$INSTANCES_FILE" ]; then
  echo "[!] No instances file found at: $INSTANCES_FILE"
  echo "    Run setup-oracle.sh first, or create the file manually."
  echo ""
  echo "    Format: [{\"name\":\"...\",\"ip\":\"...\",\"ssh_key\":\"...\",\"ssh_user\":\"...\",\"provider\":\"...\"}]"
  exit 1
fi

# Read instances
INSTANCES=$(python3 -c "
import json
with open('$INSTANCES_FILE') as f:
    data = json.load(f)
for inst in data:
    key = inst.get('ssh_key', '$HOME/.ssh/capy_bridge_proxy')
    user = inst.get('ssh_user', 'ubuntu')
    print(f\"{inst['name']}|{inst['ip']}|{user}|{key}|{inst.get('provider','custom')}\")
")

if [ -z "$INSTANCES" ]; then
  echo "[!] No instances found in $INSTANCES_FILE"
  exit 1
fi

COUNT=0
LOCAL_PORT=10800
PROXY_CONFIGS=""

while IFS='|' read -r NAME IP USER KEY PROVIDER; do
  [ -z "$IP" ] && continue
  [ "$IP" = "null" ] && continue

  COUNT=$((COUNT + 1))
  echo ""
  echo "  [$COUNT] Configuring: $NAME ($IP) via $PROVIDER"

  # --- Step 1: Test SSH connectivity ---
  echo "      Testing SSH..."
  SSH_CMD="ssh -o StrictHostKeyChecking=no -o ConnectTimeout=10 -o BatchMode=yes -i $KEY $USER@$IP"

  if ! $SSH_CMD "echo 'ok'" &>/dev/null; then
    echo "      [!] SSH failed. Instance may still be booting. Skipping."
    continue
  fi
  echo "      SSH connected."

  # --- Step 2: Harden the VPS ---
  echo "      Hardening VPS..."
  $SSH_CMD "sudo bash -s" << 'REMOTE_SCRIPT'
    # Update and minimal hardening
    export DEBIAN_FRONTEND=noninteractive

    # Disable password auth
    sed -i 's/^#*PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
    sed -i 's/^#*PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config

    # Allow TCP forwarding (needed for SSH tunnel)
    sed -i 's/^#*AllowTcpForwarding.*/AllowTcpForwarding yes/' /etc/ssh/sshd_config
    sed -i 's/^#*GatewayPorts.*/GatewayPorts no/' /etc/ssh/sshd_config

    # Keepalive
    sed -i 's/^#*ClientAliveInterval.*/ClientAliveInterval 60/' /etc/ssh/sshd_config
    sed -i 's/^#*ClientAliveCountMax.*/ClientAliveCountMax 10/' /etc/ssh/sshd_config

    # Restart SSH
    systemctl restart sshd 2>/dev/null || service ssh restart 2>/dev/null || true

    # Basic firewall - allow SSH only
    if command -v ufw &>/dev/null; then
      ufw allow 22/tcp
      ufw --force enable
    fi

    echo "VPS hardened."
REMOTE_SCRIPT

  echo "      VPS hardened."

  # --- Step 3: Test SOCKS5 tunnel ---
  echo "      Testing SOCKS5 tunnel on port $LOCAL_PORT..."

  # Start tunnel briefly to test
  ssh -f -N -D $LOCAL_PORT \
    -o StrictHostKeyChecking=no \
    -o ConnectTimeout=10 \
    -i "$KEY" \
    -p 22 \
    "$USER@$IP" 2>/dev/null

  sleep 2

  # Test connectivity through the tunnel
  TUNNEL_OK="no"
  if nc -z 127.0.0.1 $LOCAL_PORT 2>/dev/null; then
    # Test actual web access through tunnel
    TEST_IP=$(curl -s --socks5 "127.0.0.1:$LOCAL_PORT" --connect-timeout 10 "https://api.ipify.org" 2>/dev/null || true)
    if [ -n "$TEST_IP" ]; then
      echo "      Tunnel works. Exit IP: $TEST_IP"
      TUNNEL_OK="yes"
    else
      echo "      Tunnel port open but web access failed."
    fi
  else
    echo "      Tunnel port not responding."
  fi

  # Kill test tunnel
  lsof -ti:$LOCAL_PORT 2>/dev/null | xargs kill 2>/dev/null || true

  # --- Step 4: Register with Capy Bridge ---
  if [ "$TUNNEL_OK" = "yes" ]; then
    echo "      Registering proxy with Capy Bridge..."

    PROXY_CONFIGS="$PROXY_CONFIGS
{
  \"label\": \"$NAME\",
  \"host\": \"$IP\",
  \"user\": \"$USER\",
  \"key\": \"$KEY\",
  \"port\": $LOCAL_PORT,
  \"provider\": \"$PROVIDER\",
  \"publicIp\": \"$TEST_IP\"
}"
  fi

  LOCAL_PORT=$((LOCAL_PORT + 1))

done <<< "$INSTANCES"

echo ""
echo "  ============================================"
echo "  VPS CONFIGURATION COMPLETE"
echo "  Configured: $COUNT instances"
echo "  ============================================"
echo ""

# --- Generate the proxy registration script ---
REG_SCRIPT="$HOME/.capy-bridge/register-proxies.js"

cat > "$REG_SCRIPT" << 'JSEOF'
/**
 * Auto-generated proxy registration script.
 * Run this after starting the Capy Bridge server:
 *   node ~/.capy-bridge/register-proxies.js
 */

const proxyManager = require('BRIDGE_DIR/modules/proxy-manager');

async function main() {
  await proxyManager.load();

JSEOF

# Inject the proxy configs
PORT=10800
while IFS='|' read -r NAME IP USER KEY PROVIDER; do
  [ -z "$IP" ] && continue
  [ "$IP" = "null" ] && continue

  cat >> "$REG_SCRIPT" << EOF
  await proxyManager.addProxy({
    type: 'ssh',
    label: '$NAME',
    provider: '$PROVIDER',
    sshHost: '$IP',
    sshUser: '$USER',
    sshKey: '$KEY',
    localPort: $PORT,
  });
  console.log('Added: $NAME ($IP) -> localhost:$PORT');

EOF
  PORT=$((PORT + 1))
done <<< "$INSTANCES"

cat >> "$REG_SCRIPT" << 'JSEOF'
  // Connect all tunnels
  console.log('\nConnecting all tunnels...');
  const results = await proxyManager.connectAll();
  console.log('Results:', JSON.stringify(results, null, 2));

  console.log('\nProxy status:');
  const status = await proxyManager.status();
  console.log(JSON.stringify(status, null, 2));
}

main().catch(console.error);
JSEOF

# Fix the bridge dir path
sed -i.bak "s|BRIDGE_DIR|$BRIDGE_DIR|g" "$REG_SCRIPT"
rm -f "${REG_SCRIPT}.bak"

echo "  To register proxies with Capy Bridge, run:"
echo "    node $REG_SCRIPT"
echo ""
echo "  Or add proxies via the API:"
echo '    curl -X POST localhost:7888/proxy/add-ssh \\'
echo '      -H "Authorization: Bearer YOUR_TOKEN" \\'
echo "      -d '{\"label\":\"Oracle ARM 1\",\"host\":\"IP\",\"user\":\"ubuntu\",\"key\":\"$HOME/.ssh/capy_bridge_proxy\"}'"
echo ""
