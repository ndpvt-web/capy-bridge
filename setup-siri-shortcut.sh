#!/bin/bash
#
# setup-siri-shortcut.sh - Create a Siri Shortcut for "Hey Siri, Capy"
#
# This creates an Apple Shortcut that lets you say:
#   "Hey Siri, Capy" -> Siri asks what to do -> speaks command -> agent executes
#
# Since Shortcuts can't be created fully programmatically, this script:
# 1. Creates the bridge script (capy-siri.sh)
# 2. Opens Shortcuts app with instructions
# 3. Provides the exact configuration to copy
#

BRIDGE_DIR="$(cd "$(dirname "$0")" && pwd)"

echo ""
echo "  =========================================="
echo "  |   SIRI SHORTCUT SETUP                  |"
echo "  =========================================="
echo ""
echo "  This will let you say:"
echo '    "Hey Siri, Capy"'
echo "  And then tell it what to do on your Mac."
echo ""

# Make capy-siri.sh executable
chmod +x "$BRIDGE_DIR/capy-siri.sh"
echo "  [1/3] Bridge script ready: $BRIDGE_DIR/capy-siri.sh"

# Try to create shortcut via plist
echo ""
echo "  [2/3] Creating Siri Shortcut..."

# Generate the shortcut plist
python3 << 'PYEOF'
import plistlib
import os

bridge_dir = os.path.expanduser("~/capy-bridge")

# Load token
token = ""
env_path = os.path.join(bridge_dir, ".env")
if os.path.exists(env_path):
    with open(env_path) as f:
        for line in f:
            if line.startswith("CAPY_BRIDGE_TOKEN="):
                token = line.split("=", 1)[1].strip()

shell_script = f'''# Capy Voice Agent - Siri Bridge
bash {bridge_dir}/capy-siri.sh "$@"'''

shortcut = {
    'WFWorkflowMinimumClientVersionString': '900',
    'WFWorkflowMinimumClientVersion': 900,
    'WFWorkflowIcon': {
        'WFWorkflowIconStartColor': 4282601983,
        'WFWorkflowIconGlyphNumber': 59648,
    },
    'WFWorkflowClientVersion': '2302.0.4',
    'WFWorkflowOutputContentItemClasses': ['WFStringContentItem'],
    'WFWorkflowHasOutputFallback': False,
    'WFWorkflowActions': [
        # Action 1: Dictate Text
        {
            'WFWorkflowActionIdentifier': 'is.workflow.actions.dictatetext',
            'WFWorkflowActionParameters': {
                'WFSpeechLanguage': 'en_US',
                'WFDictateTextStopListening': 'After Pause',
            },
        },
        # Action 2: Run Shell Script with dictated text
        {
            'WFWorkflowActionIdentifier': 'is.workflow.actions.runscript',
            'WFWorkflowActionParameters': {
                'WFShellScript': shell_script,
                'WFInputType': 'Provided Input',
            },
        },
    ],
    'WFWorkflowTypes': ['NCWidget', 'WatchKit'],
    'WFWorkflowHasShortcutInputVariables': False,
    'WFWorkflowInputContentItemClasses': ['WFStringContentItem'],
}

output_path = '/tmp/Capy.shortcut'
with open(output_path, 'wb') as f:
    plistlib.dump(shortcut, f, fmt=plistlib.FMT_BINARY)

print(f"  Shortcut file created: {output_path}")
PYEOF

# Try to import the shortcut
if [ -f /tmp/Capy.shortcut ]; then
  echo "  Attempting to import shortcut..."
  open /tmp/Capy.shortcut 2>/dev/null
  sleep 2
  echo ""
  echo "  The Shortcuts app should have opened with the 'Capy' shortcut."
  echo "  If it asks to add it, click 'Add Shortcut'."
fi

echo ""
echo "  [3/3] Manual setup (if auto-import didn't work):"
echo ""
echo "  Open the Shortcuts app and create a new shortcut called 'Capy':"
echo ""
echo "  Step 1: Add 'Dictate Text' action"
echo "    - Language: English"
echo "    - Stop Listening: After Pause"
echo ""
echo "  Step 2: Add 'Run Shell Script' action"
echo "    - Shell: /bin/bash"
echo "    - Input: Shortcut Input"
echo "    - Script: bash ~/capy-bridge/capy-siri.sh \"\$@\""
echo ""
echo "  That's it! Now you can say:"
echo '    "Hey Siri, Capy"'
echo "  Siri will ask what you want, then pass it to the agent."
echo ""
echo "  =========================================="
echo "  |   SETUP COMPLETE                       |"
echo "  =========================================="
echo ""
echo "  Test it: shortcuts run 'Capy'"
echo "  Or say:  'Hey Siri, Capy'"
echo ""
