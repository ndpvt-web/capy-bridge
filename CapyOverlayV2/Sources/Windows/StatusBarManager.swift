import AppKit
import Combine

enum StatusBarAction {
    case toggleHUD
    case toggleVoiceAgent
    case quit
}

class StatusBarManager: NSObject {
    private var statusItem: NSStatusItem?
    private let appState: AppState
    private let onAction: (StatusBarAction) -> Void
    private var observers: [AnyCancellable] = []

    init(appState: AppState, onAction: @escaping (StatusBarAction) -> Void) {
        self.appState = appState
        self.onAction = onAction
        super.init()
        setupStatusItem()
    }

    private func setupStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)

        if let button = statusItem?.button {
            if let img = NSImage(systemSymbolName: "waveform.circle.fill",
                                 accessibilityDescription: "CapyOverlay") {
                img.size = NSSize(width: 18, height: 18)
                button.image = img
            } else {
                button.title = "C"
            }
        }

        let menu = NSMenu()

        let showItem = NSMenuItem(title: "Show / Hide HUD", action: #selector(toggleHUD), keyEquivalent: "h")
        showItem.target = self
        showItem.keyEquivalentModifierMask = [.command, .shift]
        menu.addItem(showItem)

        menu.addItem(NSMenuItem.separator())

        let statusItem2 = NSMenuItem(title: "Status: Starting...", action: nil, keyEquivalent: "")
        statusItem2.tag = 100
        statusItem2.isEnabled = false
        menu.addItem(statusItem2)

        // Audio device info
        let audioInputItem = NSMenuItem(title: "Input: --", action: nil, keyEquivalent: "")
        audioInputItem.tag = 200
        audioInputItem.isEnabled = false
        menu.addItem(audioInputItem)

        let audioOutputItem = NSMenuItem(title: "Output: --", action: nil, keyEquivalent: "")
        audioOutputItem.tag = 201
        audioOutputItem.isEnabled = false
        menu.addItem(audioOutputItem)

        let blackHoleItem = NSMenuItem(title: "BlackHole: --", action: nil, keyEquivalent: "")
        blackHoleItem.tag = 202
        blackHoleItem.isEnabled = false
        menu.addItem(blackHoleItem)

        menu.addItem(NSMenuItem.separator())

        // Keyboard shortcuts reference
        let shortcutsHeader = NSMenuItem(title: "Shortcuts", action: nil, keyEquivalent: "")
        shortcutsHeader.isEnabled = false
        menu.addItem(shortcutsHeader)

        let shortcut1 = NSMenuItem(title: "  Ctrl+Opt+C  Toggle HUD", action: nil, keyEquivalent: "")
        shortcut1.isEnabled = false
        menu.addItem(shortcut1)

        let shortcut2 = NSMenuItem(title: "  Ctrl+Opt+R  Toggle Recording", action: nil, keyEquivalent: "")
        shortcut2.isEnabled = false
        menu.addItem(shortcut2)

        let shortcut3 = NSMenuItem(title: "  Ctrl+Opt+M  Toggle Macros", action: nil, keyEquivalent: "")
        shortcut3.isEnabled = false
        menu.addItem(shortcut3)

        menu.addItem(NSMenuItem.separator())

        // Voice Agent control
        let voiceAgentItem = NSMenuItem(title: "Voice Agent: Checking...", action: #selector(toggleVoiceAgent), keyEquivalent: "v")
        voiceAgentItem.target = self
        voiceAgentItem.tag = 310
        menu.addItem(voiceAgentItem)

        menu.addItem(NSMenuItem.separator())

        let quitItem = NSMenuItem(title: "Quit CapyOverlay", action: #selector(quitApp), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        statusItem?.menu = menu

        // Observe connection status reactively
        appState.$connectionStatus
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.updateStatusMenuItem() }
            .store(in: &observers)

        appState.$voiceState
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.updateStatusMenuItem() }
            .store(in: &observers)

        appState.$isMicMuted
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.updateStatusMenuItem() }
            .store(in: &observers)

        // Audio device observers
        appState.$defaultInputDevice
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.updateAudioMenuItems() }
            .store(in: &observers)

        appState.$defaultOutputDevice
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.updateAudioMenuItems() }
            .store(in: &observers)

        appState.$hasBlackHole
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.updateAudioMenuItems() }
            .store(in: &observers)

        appState.$isVoiceAgentRunning
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in self?.updateVoiceAgentMenuItem() }
            .store(in: &observers)
    }

    private func updateStatusMenuItem() {
        guard let menu = statusItem?.menu,
              let item = menu.item(withTag: 100) else { return }
        item.title = "Status: \(appState.displayStatus)"

        // Update icon tint based on connection
        if let button = statusItem?.button {
            let color: NSColor
            switch appState.connectionStatus {
            case .connected: color = .systemGreen
            case .connecting: color = .systemOrange
            case .error: color = .systemRed
            case .disconnected: color = .secondaryLabelColor
            }
            button.contentTintColor = color
        }
    }

    private func updateAudioMenuItems() {
        guard let menu = statusItem?.menu else { return }

        if let inputItem = menu.item(withTag: 200) {
            let name = appState.defaultInputDevice.isEmpty ? "--" : appState.defaultInputDevice
            inputItem.title = "Input: \(name)"
        }
        if let outputItem = menu.item(withTag: 201) {
            let name = appState.defaultOutputDevice.isEmpty ? "--" : appState.defaultOutputDevice
            outputItem.title = "Output: \(name)"
        }
        if let bhItem = menu.item(withTag: 202) {
            if appState.hasBlackHole && appState.blackHoleIsInput {
                bhItem.title = "BlackHole: Active (Input)"
            } else if appState.hasBlackHole {
                bhItem.title = "BlackHole: Installed (Not Input)"
            } else {
                bhItem.title = "BlackHole: Not Detected"
            }
        }
    }

    private func updateVoiceAgentMenuItem() {
        guard let menu = statusItem?.menu,
              let item = menu.item(withTag: 310) else { return }
        if appState.isVoiceAgentRunning {
            item.title = "Voice Agent: Running"
            item.state = .on
        } else {
            item.title = "Voice Agent: Stopped"
            item.state = .off
        }
    }

    @objc private func toggleHUD() {
        onAction(.toggleHUD)
    }

    @objc private func toggleVoiceAgent() {
        onAction(.toggleVoiceAgent)
    }

    @objc private func quitApp() {
        onAction(.quit)
    }
}
