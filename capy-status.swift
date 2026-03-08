import Cocoa

// ============================================================
// Capy Voice - Menu Bar Status Indicator
//
// Shows a microphone icon in the macOS menu bar that changes
// based on the voice assistant state. Reads status from
// /tmp/capy-voice-status.json (written by capy-voice.js).
//
// Compile: swiftc capy-status.swift -o CapyStatus -framework Cocoa -O
// Run:     ./CapyStatus &
// ============================================================

class CapyStatusDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var timer: Timer?
    private var currentState = ""
    private var lastJSON: [String: Any] = [:]

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Hide from Dock - menu bar only
        NSApp.setActivationPolicy(.accessory)

        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)

        if let button = statusItem.button {
            setButtonIcon(button, state: "starting")
            button.toolTip = "Capy Voice Assistant"
        }

        buildMenu()

        // Poll status file every 0.5 seconds
        timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
            self?.pollStatus()
        }
    }

    // --------------------------------------------------------
    // MENU
    // --------------------------------------------------------
    private func buildMenu() {
        let menu = NSMenu()

        // Title
        let title = NSMenuItem(title: "Capy Voice", action: nil, keyEquivalent: "")
        title.isEnabled = false
        title.attributedTitle = NSAttributedString(
            string: "  Capy Voice Assistant",
            attributes: [.font: NSFont.boldSystemFont(ofSize: 13)]
        )
        menu.addItem(title)
        menu.addItem(NSMenuItem.separator())

        // Status line (tag 1)
        let status = NSMenuItem(title: "  Starting...", action: nil, keyEquivalent: "")
        status.tag = 1
        menu.addItem(status)

        // Hint / sub-info (tag 2)
        let hint = NSMenuItem(title: "  Say \"Hey Capy\" to activate", action: nil, keyEquivalent: "")
        hint.tag = 2
        hint.isEnabled = false
        menu.addItem(hint)

        menu.addItem(NSMenuItem.separator())

        // Last command (tag 3) - hidden until first command
        let cmd = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        cmd.tag = 3
        cmd.isHidden = true
        cmd.isEnabled = false
        menu.addItem(cmd)

        // Last result (tag 4) - hidden until first result
        let result = NSMenuItem(title: "", action: nil, keyEquivalent: "")
        result.tag = 4
        result.isHidden = true
        result.isEnabled = false
        menu.addItem(result)

        // Separator before history (tag 5) - hidden initially
        let histSep = NSMenuItem.separator()
        histSep.tag = 5
        histSep.isHidden = true
        menu.addItem(histSep)

        menu.addItem(NSMenuItem.separator())

        // Actions
        let logs = NSMenuItem(title: "  View Logs", action: #selector(viewLogs), keyEquivalent: "l")
        logs.target = self
        menu.addItem(logs)

        let restart = NSMenuItem(title: "  Restart Daemon", action: #selector(restartDaemon), keyEquivalent: "r")
        restart.target = self
        menu.addItem(restart)

        menu.addItem(NSMenuItem.separator())

        let quit = NSMenuItem(title: "  Quit Status Bar", action: #selector(quitApp), keyEquivalent: "q")
        quit.target = self
        menu.addItem(quit)

        statusItem.menu = menu
    }

    // --------------------------------------------------------
    // STATUS POLLING
    // --------------------------------------------------------
    private func pollStatus() {
        let path = "/tmp/capy-voice-status.json"

        guard FileManager.default.fileExists(atPath: path),
              let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let state = json["state"] as? String else {
            // No status file or invalid
            if currentState != "offline" {
                currentState = "offline"
                setButtonIcon(statusItem.button!, state: "offline")
                setMenuItem(tag: 1, title: "  Offline")
                setMenuItem(tag: 2, title: "  Run: node ~/capy-bridge/capy-voice.js")
            }
            return
        }

        // Check staleness (> 60 seconds = probably dead)
        if let ts = json["timestamp"] as? Double {
            let age = (Double(Date().timeIntervalSince1970) * 1000 - ts) / 1000
            if age > 60 {
                if currentState != "stale" {
                    currentState = "stale"
                    setButtonIcon(statusItem.button!, state: "offline")
                    setMenuItem(tag: 1, title: "  Stale (no update in \(Int(age))s)")
                    setMenuItem(tag: 2, title: "  Daemon may have crashed")
                }
                return
            }
        }

        lastJSON = json

        // Update icon and menu based on state
        guard state != currentState else {
            // State same, but update dynamic fields
            updateDynamicFields(json)
            return
        }
        currentState = state

        if let button = statusItem.button {
            setButtonIcon(button, state: state)
        }

        switch state {
        case "listening":
            setMenuItem(tag: 1, title: "  Listening...")
            setMenuItem(tag: 2, title: "  Say \"Hey Capy\" to activate")
        case "heard":
            let text = json["text"] as? String ?? ""
            setMenuItem(tag: 1, title: "  Heard speech")
            setMenuItem(tag: 2, title: "  \"\(String(text.prefix(50)))\"")
        case "activated":
            setMenuItem(tag: 1, title: "  Hey Capy! Activated")
            setMenuItem(tag: 2, title: "  Listening for command...")
        case "recording":
            setMenuItem(tag: 1, title: "  Recording command...")
            setMenuItem(tag: 2, title: "  Speak your command now")
        case "processing":
            let cmd = json["lastCommand"] as? String ?? ""
            setMenuItem(tag: 1, title: "  Processing...")
            setMenuItem(tag: 2, title: "  \"\(String(cmd.prefix(50)))\"")
            showCommandHistory(cmd: cmd)
        case "speaking":
            let cmd = json["lastCommand"] as? String ?? ""
            setMenuItem(tag: 1, title: "  Speaking result...")
            setMenuItem(tag: 2, title: "  \"\(String(cmd.prefix(50)))\"")
        case "done":
            let result = json["lastResult"] as? String ?? "Done"
            setMenuItem(tag: 1, title: "  Done!")
            setMenuItem(tag: 2, title: "  \(String(result.prefix(60)))")
            showResultHistory(result: result)
        case "error":
            let err = json["error"] as? String ?? "Unknown error"
            setMenuItem(tag: 1, title: "  Error")
            setMenuItem(tag: 2, title: "  \(String(err.prefix(60)))")
        default:
            setMenuItem(tag: 1, title: "  \(state)")
            setMenuItem(tag: 2, title: "")
        }
    }

    private func updateDynamicFields(_ json: [String: Any]) {
        // Update command/result even if state hasn't changed
        if let cmd = json["lastCommand"] as? String, !cmd.isEmpty {
            showCommandHistory(cmd: cmd)
        }
        if let result = json["lastResult"] as? String, !result.isEmpty {
            showResultHistory(result: result)
        }
    }

    // --------------------------------------------------------
    // ICON
    // --------------------------------------------------------
    private func setButtonIcon(_ button: NSStatusBarButton, state: String) {
        // Use SF Symbols on macOS 11+ with emoji fallback
        let symbolName: String
        let fallback: String

        switch state {
        case "listening":
            symbolName = "mic.fill"
            fallback = " 🎙 "
        case "heard":
            symbolName = "ear.fill"
            fallback = " 👂 "
        case "activated":
            symbolName = "sparkles"
            fallback = " ✨ "
        case "recording":
            symbolName = "waveform"
            fallback = " 🔴 "
        case "processing":
            symbolName = "brain.head.profile"
            fallback = " ⚡ "
        case "speaking":
            symbolName = "speaker.wave.2.fill"
            fallback = " 💬 "
        case "done":
            symbolName = "checkmark.circle.fill"
            fallback = " ✅ "
        case "error":
            symbolName = "exclamationmark.triangle.fill"
            fallback = " ⚠️ "
        case "offline", "stale":
            symbolName = "mic.slash.fill"
            fallback = " 🎙❌ "
        default:
            symbolName = "mic.fill"
            fallback = " 🎙 "
        }

        DispatchQueue.main.async {
            if #available(macOS 11.0, *),
               let image = NSImage(systemSymbolName: symbolName, accessibilityDescription: "Capy Voice - \(state)") {
                image.isTemplate = true
                let config = NSImage.SymbolConfiguration(pointSize: 16, weight: .medium)
                let configured = image.withSymbolConfiguration(config) ?? image
                button.image = configured
                button.title = ""
            } else {
                button.image = nil
                button.title = fallback
            }
        }
    }

    // --------------------------------------------------------
    // MENU HELPERS
    // --------------------------------------------------------
    private func setMenuItem(tag: Int, title: String) {
        DispatchQueue.main.async {
            self.statusItem.menu?.item(withTag: tag)?.title = title
        }
    }

    private func showCommandHistory(cmd: String) {
        DispatchQueue.main.async {
            if let item = self.statusItem.menu?.item(withTag: 3) {
                item.title = "  Last: \"\(String(cmd.prefix(50)))\""
                item.isHidden = false
            }
            self.statusItem.menu?.item(withTag: 5)?.isHidden = false
        }
    }

    private func showResultHistory(result: String) {
        DispatchQueue.main.async {
            if let item = self.statusItem.menu?.item(withTag: 4) {
                item.title = "  Result: \(String(result.prefix(50)))"
                item.isHidden = false
            }
        }
    }

    // --------------------------------------------------------
    // ACTIONS
    // --------------------------------------------------------
    @objc private func viewLogs() {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        task.arguments = ["-a", "Terminal", "/tmp/capy-voice.log"]
        try? task.run()
    }

    @objc private func restartDaemon() {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/bash")
        task.arguments = ["-c", """
            pkill -f 'node capy-voice.js' 2>/dev/null
            sleep 1
            cd ~/capy-bridge && nohup node capy-voice.js >> /tmp/capy-voice.log 2>&1 &
        """]
        try? task.run()
    }

    @objc private func quitApp() {
        NSApp.terminate(nil)
    }
}

// ============================================================
// ENTRY POINT
// ============================================================
let app = NSApplication.shared
let delegate = CapyStatusDelegate()
app.delegate = delegate
app.run()
