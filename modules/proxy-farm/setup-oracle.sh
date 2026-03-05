#!/bin/bash
#
# Oracle Cloud Free Tier - Proxy Setup
#
# Oracle is the MOST GENEROUS free tier:
#   - 4x ARM Ampere A1 instances (24GB RAM, 4 OCPUs total) - FOREVER FREE
#   - 2x AMD instances (1GB RAM each) - FOREVER FREE
#   = 6 unique IPs, zero cost, no expiration
#
# This script helps you set up and configure Oracle Cloud instances
# as SOCKS5 proxy servers for Capy Bridge.
#
# PREREQUISITES:
#   1. Create Oracle Cloud account: https://cloud.oracle.com/
#      (requires credit card for verification, but NEVER charges for free tier)
#   2. Install OCI CLI: brew install oci-cli
#   3. Run: oci setup config
#

set -e

echo ""
echo "  ============================================"
echo "  ORACLE CLOUD FREE PROXY FARM SETUP"
echo "  ============================================"
echo ""
echo "  This will create up to 6 free VPS instances"
echo "  on Oracle Cloud and configure them as SOCKS5"
echo "  proxies for Capy Bridge."
echo ""

# --- Config ---
COMPARTMENT_ID="${OCI_COMPARTMENT_ID:-}"
SSH_KEY_PATH="$HOME/.ssh/capy_bridge_proxy"
REGION="${OCI_REGION:-us-ashburn-1}"
INSTANCES_FILE="$HOME/.capy-bridge/oracle-instances.json"

# --- Check prerequisites ---
if ! command -v oci &> /dev/null; then
  echo "[!] OCI CLI not found. Installing..."
  brew install oci-cli 2>/dev/null || pip3 install oci-cli
  echo ""
  echo "  Run 'oci setup config' to configure, then re-run this script."
  exit 1
fi

# --- Generate SSH key if needed ---
if [ ! -f "$SSH_KEY_PATH" ]; then
  echo "[*] Generating SSH key pair..."
  ssh-keygen -t ed25519 -f "$SSH_KEY_PATH" -N "" -C "capy-bridge-proxy"
  echo "  Key saved to: $SSH_KEY_PATH"
fi

SSH_PUB_KEY=$(cat "${SSH_KEY_PATH}.pub")

# --- Get compartment ID ---
if [ -z "$COMPARTMENT_ID" ]; then
  echo "[*] Getting tenancy/compartment info..."
  COMPARTMENT_ID=$(oci iam compartment list --query 'data[0].id' --raw-output 2>/dev/null || true)
  if [ -z "$COMPARTMENT_ID" ]; then
    COMPARTMENT_ID=$(oci iam tenancy get --query 'data.id' --raw-output 2>/dev/null || true)
  fi
  if [ -z "$COMPARTMENT_ID" ]; then
    echo "[!] Could not determine compartment ID."
    echo "    Set OCI_COMPARTMENT_ID env variable and re-run."
    exit 1
  fi
fi

echo "[*] Compartment: $COMPARTMENT_ID"
echo "[*] Region: $REGION"
echo ""

# --- Get availability domain ---
AD=$(oci iam availability-domain list \
  --compartment-id "$COMPARTMENT_ID" \
  --query 'data[0].name' --raw-output)

echo "[*] Availability Domain: $AD"

# --- Get free tier image (Oracle Linux or Ubuntu) ---
echo "[*] Finding Ubuntu image..."
IMAGE_ID=$(oci compute image list \
  --compartment-id "$COMPARTMENT_ID" \
  --operating-system "Canonical Ubuntu" \
  --operating-system-version "22.04" \
  --shape "VM.Standard.A1.Flex" \
  --sort-by TIMECREATED --sort-order DESC \
  --query 'data[0].id' --raw-output 2>/dev/null || true)

if [ -z "$IMAGE_ID" ]; then
  # Fallback to Oracle Linux
  IMAGE_ID=$(oci compute image list \
    --compartment-id "$COMPARTMENT_ID" \
    --operating-system "Oracle Linux" \
    --operating-system-version "8" \
    --shape "VM.Standard.A1.Flex" \
    --sort-by TIMECREATED --sort-order DESC \
    --query 'data[0].id' --raw-output)
fi

echo "[*] Image ID: ${IMAGE_ID:0:20}..."

# --- Create VCN and subnet (if not exists) ---
echo ""
echo "[*] Setting up network..."

VCN_ID=$(oci network vcn list \
  --compartment-id "$COMPARTMENT_ID" \
  --display-name "capy-bridge-vcn" \
  --query 'data[0].id' --raw-output 2>/dev/null || true)

if [ -z "$VCN_ID" ] || [ "$VCN_ID" = "null" ]; then
  echo "  Creating VCN..."
  VCN_ID=$(oci network vcn create \
    --compartment-id "$COMPARTMENT_ID" \
    --cidr-blocks '["10.0.0.0/16"]' \
    --display-name "capy-bridge-vcn" \
    --dns-label "capybridge" \
    --query 'data.id' --raw-output)
  echo "  VCN created: ${VCN_ID:0:20}..."

  # Internet gateway
  IG_ID=$(oci network internet-gateway create \
    --compartment-id "$COMPARTMENT_ID" \
    --vcn-id "$VCN_ID" \
    --is-enabled true \
    --display-name "capy-bridge-igw" \
    --query 'data.id' --raw-output)

  # Route table
  RT_ID=$(oci network route-table list \
    --compartment-id "$COMPARTMENT_ID" \
    --vcn-id "$VCN_ID" \
    --query 'data[0].id' --raw-output)

  oci network route-table update \
    --rt-id "$RT_ID" \
    --route-rules "[{\"destination\":\"0.0.0.0/0\",\"destinationType\":\"CIDR_BLOCK\",\"networkEntityId\":\"$IG_ID\"}]" \
    --force

  # Security list - allow SSH
  SL_ID=$(oci network security-list list \
    --compartment-id "$COMPARTMENT_ID" \
    --vcn-id "$VCN_ID" \
    --query 'data[0].id' --raw-output)

  oci network security-list update \
    --security-list-id "$SL_ID" \
    --ingress-security-rules '[{"protocol":"6","source":"0.0.0.0/0","tcpOptions":{"destinationPortRange":{"min":22,"max":22}}}]' \
    --egress-security-rules '[{"protocol":"all","destination":"0.0.0.0/0"}]' \
    --force

  # Subnet
  SUBNET_ID=$(oci network subnet create \
    --compartment-id "$COMPARTMENT_ID" \
    --vcn-id "$VCN_ID" \
    --cidr-block "10.0.1.0/24" \
    --display-name "capy-bridge-subnet" \
    --availability-domain "$AD" \
    --query 'data.id' --raw-output)
else
  SUBNET_ID=$(oci network subnet list \
    --compartment-id "$COMPARTMENT_ID" \
    --vcn-id "$VCN_ID" \
    --query 'data[0].id' --raw-output)
fi

echo "  Network ready."

# --- Create ARM instances (up to 4) ---
echo ""
echo "[*] Creating ARM instances (free tier: up to 4)..."

mkdir -p "$(dirname "$INSTANCES_FILE")"
echo '[]' > "$INSTANCES_FILE"

CREATED=0
for i in 1 2 3 4; do
  echo "  Creating ARM instance $i/4..."

  INSTANCE_ID=$(oci compute instance launch \
    --compartment-id "$COMPARTMENT_ID" \
    --availability-domain "$AD" \
    --shape "VM.Standard.A1.Flex" \
    --shape-config '{"ocpus":1,"memoryInGBs":6}' \
    --image-id "$IMAGE_ID" \
    --subnet-id "$SUBNET_ID" \
    --display-name "capy-proxy-arm-$i" \
    --ssh-authorized-keys-file "${SSH_KEY_PATH}.pub" \
    --assign-public-ip true \
    --query 'data.id' --raw-output 2>/dev/null || true)

  if [ -n "$INSTANCE_ID" ] && [ "$INSTANCE_ID" != "null" ]; then
    echo "  Instance $i created: ${INSTANCE_ID:0:20}..."
    CREATED=$((CREATED + 1))

    # Wait for public IP
    sleep 10
    PUBLIC_IP=$(oci compute instance list-vnics \
      --instance-id "$INSTANCE_ID" \
      --query 'data[0]."public-ip"' --raw-output 2>/dev/null || true)

    echo "  Public IP: ${PUBLIC_IP:-pending}"

    # Save to instances file
    python3 -c "
import json
with open('$INSTANCES_FILE', 'r') as f:
    data = json.load(f)
data.append({
    'id': '$INSTANCE_ID',
    'name': 'capy-proxy-arm-$i',
    'ip': '${PUBLIC_IP}',
    'shape': 'ARM',
    'provider': 'oracle',
    'ssh_key': '$SSH_KEY_PATH',
    'ssh_user': 'ubuntu'
})
with open('$INSTANCES_FILE', 'w') as f:
    json.dump(data, f, indent=2)
"
  else
    echo "  Instance $i: skipped (limit may be reached)"
  fi
done

# --- Create AMD instances (up to 2) ---
echo ""
echo "[*] Creating AMD instances (free tier: up to 2)..."

AMD_IMAGE=$(oci compute image list \
  --compartment-id "$COMPARTMENT_ID" \
  --operating-system "Canonical Ubuntu" \
  --operating-system-version "22.04" \
  --shape "VM.Standard.E2.1.Micro" \
  --sort-by TIMECREATED --sort-order DESC \
  --query 'data[0].id' --raw-output 2>/dev/null || echo "$IMAGE_ID")

for i in 1 2; do
  echo "  Creating AMD instance $i/2..."

  INSTANCE_ID=$(oci compute instance launch \
    --compartment-id "$COMPARTMENT_ID" \
    --availability-domain "$AD" \
    --shape "VM.Standard.E2.1.Micro" \
    --image-id "$AMD_IMAGE" \
    --subnet-id "$SUBNET_ID" \
    --display-name "capy-proxy-amd-$i" \
    --ssh-authorized-keys-file "${SSH_KEY_PATH}.pub" \
    --assign-public-ip true \
    --query 'data.id' --raw-output 2>/dev/null || true)

  if [ -n "$INSTANCE_ID" ] && [ "$INSTANCE_ID" != "null" ]; then
    echo "  Instance $i created: ${INSTANCE_ID:0:20}..."
    CREATED=$((CREATED + 1))

    sleep 10
    PUBLIC_IP=$(oci compute instance list-vnics \
      --instance-id "$INSTANCE_ID" \
      --query 'data[0]."public-ip"' --raw-output 2>/dev/null || true)

    echo "  Public IP: ${PUBLIC_IP:-pending}"

    python3 -c "
import json
with open('$INSTANCES_FILE', 'r') as f:
    data = json.load(f)
data.append({
    'id': '$INSTANCE_ID',
    'name': 'capy-proxy-amd-$i',
    'ip': '${PUBLIC_IP}',
    'shape': 'AMD',
    'provider': 'oracle',
    'ssh_key': '$SSH_KEY_PATH',
    'ssh_user': 'ubuntu'
})
with open('$INSTANCES_FILE', 'w') as f:
    json.dump(data, f, indent=2)
"
  else
    echo "  Instance $i: skipped (limit reached)"
  fi
done

echo ""
echo "  ============================================"
echo "  ORACLE CLOUD SETUP COMPLETE"
echo "  Created $CREATED instances"
echo "  ============================================"
echo ""
echo "  Instances saved to: $INSTANCES_FILE"
echo "  SSH key: $SSH_KEY_PATH"
echo ""
echo "  Wait 2-3 minutes for instances to boot, then run:"
echo "    bash proxy-farm/configure-vps.sh"
echo ""
echo "  This will configure all VPS instances as SOCKS5 proxies"
echo "  and register them with Capy Bridge."
echo ""
