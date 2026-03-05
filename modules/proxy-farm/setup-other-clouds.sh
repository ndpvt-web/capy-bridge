#!/bin/bash
#
# Quick setup guides for other free cloud providers
# Each gives you 1-2 additional free proxy IPs
#

echo ""
echo "  ============================================"
echo "  FREE CLOUD PROXY SETUP GUIDES"
echo "  ============================================"
echo ""

cat << 'GUIDE'

  ================================================
  1. GOOGLE CLOUD - 1 free VM forever
  ================================================

  Free tier: 1x e2-micro in us-west1, us-central1, or us-east1

  Steps:
    a) Go to: https://cloud.google.com/
    b) Create account (gives $300 credit too)
    c) Install gcloud CLI: brew install google-cloud-sdk
    d) Run:

       gcloud auth login
       gcloud config set project YOUR_PROJECT_ID

       gcloud compute instances create capy-proxy-gcp \
         --zone=us-central1-a \
         --machine-type=e2-micro \
         --image-family=ubuntu-2204-lts \
         --image-project=ubuntu-os-cloud \
         --boot-disk-size=30GB \
         --metadata=ssh-keys="ubuntu:$(cat ~/.ssh/capy_bridge_proxy.pub)"

       # Get the IP:
       gcloud compute instances describe capy-proxy-gcp \
         --zone=us-central1-a \
         --format='get(networkInterfaces[0].accessConfigs[0].natIP)'

    e) Allow SSH in firewall (usually already open)

  ================================================
  2. AWS - 1 free VM for 12 months
  ================================================

  Free tier: 1x t2.micro (750 hours/month) for first 12 months

  Steps:
    a) Go to: https://aws.amazon.com/free/
    b) Create account
    c) Install AWS CLI: brew install awscli
    d) Run:

       aws configure

       # Create key pair
       aws ec2 import-key-pair \
         --key-name capy-bridge \
         --public-key-material fileb://~/.ssh/capy_bridge_proxy.pub

       # Launch instance
       aws ec2 run-instances \
         --image-id ami-0c7217cdde317cfec \
         --instance-type t2.micro \
         --key-name capy-bridge \
         --security-groups default \
         --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=capy-proxy-aws}]'

       # Get IP
       aws ec2 describe-instances \
         --filters "Name=tag:Name,Values=capy-proxy-aws" \
         --query 'Reservations[0].Instances[0].PublicIpAddress' --output text

    e) Open port 22 in security group if needed

  ================================================
  3. AZURE - 1 free VM for 12 months
  ================================================

  Free tier: 1x B1s (750 hours/month) for 12 months

  Steps:
    a) Go to: https://azure.microsoft.com/free/
    b) Create account
    c) Install Azure CLI: brew install azure-cli
    d) Run:

       az login

       az group create --name capy-proxy --location eastus

       az vm create \
         --resource-group capy-proxy \
         --name capy-proxy-azure \
         --image Ubuntu2204 \
         --size Standard_B1s \
         --admin-username ubuntu \
         --ssh-key-values ~/.ssh/capy_bridge_proxy.pub

       # IP is shown in the output

    e) Open SSH port:
       az vm open-port --resource-group capy-proxy \
         --name capy-proxy-azure --port 22

  ================================================
  4. SUMMARY: WHAT YOU GET FOR FREE
  ================================================

  Oracle Cloud:  6 VMs (forever free)  = 6 IPs
  Google Cloud:  1 VM  (forever free)  = 1 IP
  AWS:           1 VM  (12 months)     = 1 IP
  Azure:         1 VM  (12 months)     = 1 IP
  ─────────────────────────────────────────────
  Total:         9 VMs                 = 9 unique IPs

  With 3 accounts per IP = 27 accounts covered
  With timing rotation   = 30+ accounts easily

  ================================================

GUIDE

echo ""
echo "  After creating instances on any provider, add them to"
echo "  ~/.capy-bridge/oracle-instances.json with the format:"
echo ""
echo '  {"name":"capy-proxy-gcp","ip":"34.x.x.x","provider":"google","ssh_key":"~/.ssh/capy_bridge_proxy","ssh_user":"ubuntu"}'
echo ""
echo "  Then run: bash proxy-farm/configure-vps.sh"
echo ""
