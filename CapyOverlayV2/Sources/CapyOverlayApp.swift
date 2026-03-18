import SwiftUI
import AppKit
import Combine

@main
struct CapyOverlayApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

    var body: some Scene {
        Settings {
            EmptyView()
        }
    }
}

class AppDelegate: NSObject, NSApplicationDelegate {
    var statusBarManager: StatusBarManager?
    var hudPanel: HUDPanel?
    let appState = AppState()
    let config = Configuration.parse()
    var sseClient: SSEClient?
    var callSSEClient: SSEClient?
    var apiClient: APIClient?
    var featurePanelManager: FeaturePanelManager?
    var inputCapture: InputCapture?
    var audioMonitor: AudioMonitor?
    var globalHotkeys: GlobalHotkeys?
    private var panelObserver: AnyCancellable?
    private var voiceAgentTimer: Timer?
    private var actionObservers: [AnyCancellable] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Hide from dock
        NSApp.setActivationPolicy(.accessory)

        // Setup API client
        apiClient = APIClient(baseURL: config.baseURL, token: config.token)

        // Setup menu bar
        statusBarManager = StatusBarManager(appState: appState) { [weak self] action in
            self?.handleMenuAction(action)
        }

        // Setup floating HUD
        hudPanel = HUDPanel(appState: appState)
        hudPanel?.show()

        // Setup feature panel manager
        featurePanelManager = FeaturePanelManager(appState: appState, apiClient: apiClient!)
        featurePanelManager?.appDelegate = self

        // Observe open panels set to show/hide panels
        panelObserver = appState.$openPanels
            .receive(on: RunLoop.main)
            .sink { [weak self] panels in
                self?.handlePanelChanges(panels)
            }

        // Start audio monitor (CoreAudio BlackHole detection)
        audioMonitor = AudioMonitor()
        audioMonitor?.appState = appState
        audioMonitor?.start()

        // Register global keyboard shortcuts
        globalHotkeys = GlobalHotkeys()
        globalHotkeys?.onToggleHUD = { [weak self] in
            self?.handleMenuAction(.toggleHUD)
        }
        globalHotkeys?.onToggleRecording = { [weak self] in
            guard let self = self else { return }
            if self.appState.openPanels.contains(.rec) {
                self.appState.openPanels.remove(.rec)
            } else {
                self.appState.openPanels.insert(.rec)
            }
        }
        globalHotkeys?.onToggleMacros = { [weak self] in
            guard let self = self else { return }
            if self.appState.openPanels.contains(.macros) {
                self.appState.openPanels.remove(.macros)
            } else {
                self.appState.openPanels.insert(.macros)
            }
        }
        globalHotkeys?.start()

        // Hide the ghost Settings window created by SwiftUI (needs delay for lazy creation)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
            for window in NSApp.windows where !(window is HUDPanel) && !(window is KeyablePanel) {
                if window.title.isEmpty || window.title == "Settings" {
                    window.orderOut(nil)
                    window.setIsVisible(false)
                }
            }
        }

        // Connect to server SSE stream
        connectSSE()

        // Start voice agent status polling (every 10s)
        checkVoiceAgentStatus()
        voiceAgentTimer = Timer.scheduledTimer(withTimeInterval: 10.0, repeats: true) { [weak self] _ in
            self?.checkVoiceAgentStatus()
        }

        // Subscribe to HUD button actions
        appState.micToggleAction
            .receive(on: RunLoop.main)
            .sink { [weak self] in self?.toggleMic() }
            .store(in: &actionObservers)

        appState.voiceAgentToggleAction
            .receive(on: RunLoop.main)
            .sink { [weak self] in self?.toggleVoiceAgent() }
            .store(in: &actionObservers)

        print("[CapyOverlay v2] Started")
        print("[CapyOverlay v2] Host: \(config.host)")
        print("[CapyOverlay v2] Token: \(String(config.token.prefix(20)))...")
    }

    func applicationWillTerminate(_ notification: Notification) {
        sseClient?.stop()
        callSSEClient?.stop()
        inputCapture?.stopRecording()
        audioMonitor?.stop()
        globalHotkeys?.stop()
        voiceAgentTimer?.invalidate()
    }

    private func handleMenuAction(_ action: StatusBarAction) {
        switch action {
        case .toggleHUD:
            if let panel = hudPanel {
                if panel.isVisible {
                    panel.orderOut(nil)
                    appState.isHUDVisible = false
                } else {
                    panel.show()
                    appState.isHUDVisible = true
                }
            }
        case .toggleVoiceAgent:
            toggleVoiceAgent()
        case .quit:
            sseClient?.stop()
            callSSEClient?.stop()
            NSApp.terminate(nil)
        }
    }

    private func handlePanelChanges(_ panels: Set<ActiveFeature>) {
        guard let manager = featurePanelManager else { return }

        // Call Agent
        if panels.contains(.call) {
            manager.showCallAgent()
        } else {
            manager.hideCallAgent()
        }

        // Meeting Notes
        if panels.contains(.notes) {
            manager.showMeetingNotes()
        } else {
            manager.hideMeetingNotes()
        }

        // Meeting Proxy
        if panels.contains(.proxy) {
            manager.showMeetingProxy()
        } else {
            manager.hideMeetingProxy()
        }

        // Macro Recording (not a panel — toggles event tap)
        if panels.contains(.rec) {
            if !appState.isMacroRecording {
                startMacroRecording()
            }
        } else {
            if appState.isMacroRecording {
                stopMacroRecording()
            }
        }

        // Macro Library
        if panels.contains(.macros) {
            manager.showMacroLibrary()
        } else {
            manager.hideMacroLibrary()
        }
    }

    // MARK: - Call Agent

    func startCallAgent(systemPrompt: String?) {
        guard let apiClient = apiClient else { return }
        appState.callStatus = "Starting..."

        Task {
            do {
                let response = try await apiClient.callAgentStart(systemPrompt: systemPrompt)
                await MainActor.run {
                    self.appState.isCallActive = true
                    self.appState.callSessionId = response.sessionId
                    self.appState.callHasBlackHole = response.blackhole
                    self.appState.callTranscript = []
                    self.appState.callTurnCount = 0
                    self.appState.callLLMLatency = "--"
                    self.appState.callTTSLatency = "--"
                    self.appState.callPartialText = ""
                    self.appState.callStatus = response.blackhole ? "Active (BlackHole)" : "Active (Speakers)"
                    self.startCallSSE()
                }
            } catch {
                await MainActor.run {
                    self.appState.callStatus = "Error: \(error.localizedDescription)"
                }
            }
        }
    }

    func stopCallAgent() {
        guard let apiClient = apiClient else { return }
        appState.callStatus = "Stopping..."

        callSSEClient?.stop()
        callSSEClient = nil

        Task {
            do {
                let response = try await apiClient.callAgentStop()
                let dur = response.duration.map { "\($0 / 1000)s" } ?? ""
                await MainActor.run {
                    self.appState.isCallActive = false
                    self.appState.callSessionId = nil
                    self.appState.callStatus = "Ended (\(response.turns) turns, \(dur))"
                }
            } catch {
                await MainActor.run {
                    self.appState.isCallActive = false
                    self.appState.callStatus = "Stopped"
                }
            }
        }
    }

    func updateCallAgentConfig(systemPrompt: String) {
        guard let apiClient = apiClient else { return }
        Task {
            try? await apiClient.callAgentConfig(systemPrompt: systemPrompt)
        }
    }

    func startCallSSE() {
        callSSEClient?.stop()

        guard let url = URL(string: "\(config.baseURL)/call-agent/stream") else { return }

        callSSEClient = SSEClient(url: url, token: config.token)
        callSSEClient?.onEvent = { [weak self] event in
            self?.appState.handleCallSSEEvent(event)
        }
        callSSEClient?.start()
        print("[CapyOverlay v2] Call agent SSE started")
    }

    // MARK: - Meeting Notes

    func startMeeting(title: String?) {
        guard let apiClient = apiClient else { return }
        appState.meetingStatus = "Starting..."

        Task {
            do {
                let response = try await apiClient.meetingStart(title: title)
                await MainActor.run {
                    self.appState.isMeetingActive = true
                    self.appState.meetingId = response.meetingId
                    self.appState.meetingTitle = response.title
                    self.appState.meetingTranscript = []
                    self.appState.meetingNotes = ""
                    self.appState.meetingSummary = ""
                    self.appState.meetingStatus = "Recording"
                    self.appState.startMeetingTimer()
                }
            } catch {
                await MainActor.run {
                    self.appState.meetingStatus = "Error: \(error.localizedDescription)"
                }
            }
        }
    }

    func stopMeeting() {
        guard let apiClient = apiClient else { return }
        appState.meetingStatus = "Stopping..."

        Task {
            do {
                let response = try await apiClient.meetingStop()
                await MainActor.run {
                    self.appState.isMeetingActive = false
                    self.appState.stopMeetingTimer()
                    if let summary = response.summary {
                        self.appState.meetingSummary = summary
                    }
                    if let title = response.title {
                        self.appState.meetingTitle = title
                    }
                    self.appState.meetingStatus = "Complete"
                }
            } catch {
                await MainActor.run {
                    self.appState.isMeetingActive = false
                    self.appState.stopMeetingTimer()
                    self.appState.meetingStatus = "Stopped"
                }
            }
        }
    }

    func updateMeetingTitle(title: String) {
        guard let apiClient = apiClient else { return }
        Task {
            try? await apiClient.meetingTitle(title: title)
        }
    }

    // MARK: - Meeting Proxy

    func startProxy(autoPilot: Bool, instructions: String?) {
        guard let apiClient = apiClient else { return }
        appState.proxyStatus = "Starting..."

        Task {
            do {
                _ = try await apiClient.proxyStart(autoPilot: autoPilot, instructions: instructions)
                await MainActor.run {
                    self.appState.isProxyActive = true
                    self.appState.proxyAutoPilot = autoPilot
                    self.appState.proxyMuted = false
                    self.appState.proxyContext = []
                    self.appState.proxyResponseText = ""
                    self.appState.proxyHasPending = false
                    self.appState.proxyStatus = autoPilot ? "Auto-pilot" : "Active"
                }
            } catch {
                await MainActor.run {
                    self.appState.proxyStatus = "Error: \(error.localizedDescription)"
                }
            }
        }
    }

    func stopProxy() {
        guard let apiClient = apiClient else { return }
        appState.proxyStatus = "Stopping..."

        Task {
            do {
                let response = try await apiClient.proxyStop()
                let dur = response.duration.map { "\($0 / 1000)s" } ?? ""
                await MainActor.run {
                    self.appState.isProxyActive = false
                    self.appState.proxyHasPending = false
                    self.appState.proxyStatus = "Ended (\(response.responseCount) responses, \(dur))"
                }
            } catch {
                await MainActor.run {
                    self.appState.isProxyActive = false
                    self.appState.proxyStatus = "Stopped"
                }
            }
        }
    }

    func updateProxyInstructions(instructions: String) {
        guard let apiClient = apiClient else { return }
        Task {
            try? await apiClient.proxyInstruct(instructions: instructions)
        }
    }

    func toggleProxyAutopilot() {
        guard let apiClient = apiClient else { return }
        let newValue = !appState.proxyAutoPilot
        Task {
            try? await apiClient.proxyAutopilot(enable: newValue)
            await MainActor.run {
                self.appState.proxyAutoPilot = newValue
            }
        }
    }

    func toggleProxyMute() {
        guard let apiClient = apiClient else { return }
        Task {
            let muted = try await apiClient.proxyMute()
            await MainActor.run {
                self.appState.proxyMuted = muted
            }
        }
    }

    func proxyGenerate() {
        guard let apiClient = apiClient else { return }
        appState.proxyStatus = "Generating..."
        Task {
            do {
                let response = try await apiClient.proxyRespond()
                await MainActor.run {
                    self.appState.proxyResponseText = response.text
                    self.appState.proxyHasPending = true
                    self.appState.proxyResponseIsAuto = false
                    self.appState.proxyStatus = "Response Ready"
                }
            } catch {
                await MainActor.run {
                    self.appState.proxyStatus = "Error: \(error.localizedDescription)"
                }
            }
        }
    }

    func proxySend() {
        guard let apiClient = apiClient else { return }
        Task {
            try? await apiClient.proxySend()
            await MainActor.run {
                self.appState.proxyHasPending = false
                self.appState.proxyResponseText = ""
                self.appState.proxyStatus = "Active"
            }
        }
    }

    func proxyCancel() {
        guard let apiClient = apiClient else { return }
        Task {
            try? await apiClient.proxyCancel()
            await MainActor.run {
                self.appState.proxyHasPending = false
                self.appState.proxyResponseText = ""
                self.appState.proxyStatus = "Active"
            }
        }
    }

    // MARK: - Macro Recording

    func startMacroRecording() {
        guard let apiClient = apiClient else { return }

        // Create InputCapture if needed
        if inputCapture == nil {
            inputCapture = InputCapture(baseURL: config.baseURL, token: config.token)
            inputCapture?.appState = appState
        }

        Task {
            do {
                let response = try await apiClient.macroRecordStart(name: nil)
                await MainActor.run {
                    self.appState.macroRecordingId = response.macroId
                    self.appState.macroStepCount = 0

                    let started = self.inputCapture?.startRecording() ?? false
                    if started {
                        self.appState.isMacroRecording = true
                        print("[CapyOverlay v2] Macro recording started: \(response.macroId)")
                    } else {
                        self.appState.isMacroRecording = false
                        self.appState.openPanels.remove(.rec)
                        print("[CapyOverlay v2] Failed to start event tap — check Accessibility permission")
                    }
                }
            } catch {
                await MainActor.run {
                    self.appState.openPanels.remove(.rec)
                    print("[CapyOverlay v2] Macro record start failed: \(error)")
                }
            }
        }
    }

    func stopMacroRecording() {
        guard let apiClient = apiClient else { return }

        inputCapture?.stopRecording()

        Task {
            do {
                let response = try await apiClient.macroRecordStop(name: nil)
                await MainActor.run {
                    self.appState.isMacroRecording = false
                    self.appState.macroRecordingId = nil
                    print("[CapyOverlay v2] Macro saved: \(response.name) (\(response.stepCount) steps)")
                }
            } catch {
                await MainActor.run {
                    self.appState.isMacroRecording = false
                    self.appState.macroRecordingId = nil
                    print("[CapyOverlay v2] Macro record stop failed: \(error)")
                }
            }
        }
    }

    // MARK: - Macro Library

    func loadMacroList() {
        guard let apiClient = apiClient else { return }
        appState.macroLibraryLoading = true

        Task {
            do {
                let response = try await apiClient.macroList()
                await MainActor.run {
                    self.appState.macroList = response.macros
                    self.appState.macroLibraryLoading = false
                }
            } catch {
                await MainActor.run {
                    self.appState.macroLibraryLoading = false
                    print("[CapyOverlay v2] Macro list failed: \(error)")
                }
            }
        }
    }

    func runMacro(id: String) {
        guard let apiClient = apiClient else { return }
        Task {
            do {
                try await apiClient.macroRun(id: id)
                print("[CapyOverlay v2] Macro run: \(id)")
            } catch {
                print("[CapyOverlay v2] Macro run failed: \(error)")
            }
        }
    }

    func deleteMacro(id: String) {
        guard let apiClient = apiClient else { return }
        Task {
            do {
                try await apiClient.macroDelete(id: id)
                await MainActor.run {
                    self.appState.macroList.removeAll { $0.id == id }
                }
                print("[CapyOverlay v2] Macro deleted: \(id)")
            } catch {
                print("[CapyOverlay v2] Macro delete failed: \(error)")
            }
        }
    }

    // MARK: - Mic Control

    func toggleMic() {
        guard let apiClient = apiClient else { return }
        Task {
            do {
                let muted = try await apiClient.micToggle()
                await MainActor.run {
                    self.appState.isMicMuted = muted
                }
            } catch {
                print("[CapyOverlay v2] Mic toggle failed: \(error)")
            }
        }
    }

    // MARK: - Voice Agent Control

    func checkVoiceAgentStatus() {
        guard let apiClient = apiClient else { return }
        Task {
            do {
                let running = try await apiClient.voiceAgentIsRunning()
                await MainActor.run {
                    if self.appState.isVoiceAgentRunning != running {
                        print("[CapyOverlay v2] Voice agent status changed: \(running ? "running" : "stopped")")
                    }
                    self.appState.isVoiceAgentRunning = running
                }
            } catch {
                print("[CapyOverlay v2] Voice agent status check failed: \(error)")
            }
        }
    }

    func toggleVoiceAgent() {
        guard let apiClient = apiClient else { return }
        let shouldStart = !appState.isVoiceAgentRunning

        // Immediately update UI for responsiveness
        appState.isVoiceAgentRunning = shouldStart

        Task {
            do {
                if shouldStart {
                    try await apiClient.voiceAgentStart()
                    print("[CapyOverlay v2] Voice agent starting...")
                    try? await Task.sleep(nanoseconds: 3_000_000_000)
                } else {
                    try await apiClient.voiceAgentStop()
                    print("[CapyOverlay v2] Voice agent stopping...")
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                }
                // Verify actual status
                let running = try await apiClient.voiceAgentIsRunning()
                await MainActor.run {
                    self.appState.isVoiceAgentRunning = running
                }
            } catch {
                print("[CapyOverlay v2] Voice agent toggle failed: \(error)")
                // Revert on failure
                await MainActor.run {
                    self.appState.isVoiceAgentRunning = !shouldStart
                }
            }
        }
    }

    // MARK: - Main SSE

    private func connectSSE() {
        guard let url = URL(string: "\(config.baseURL)/voice/overlay/stream") else {
            appState.connectionStatus = .error
            appState.lastError = "Invalid server URL: \(config.baseURL)"
            print("[CapyOverlay v2] ERROR: Invalid URL — \(config.baseURL)")
            return
        }

        appState.connectionStatus = .connecting
        appState.statusText = "Connecting..."

        sseClient = SSEClient(url: url, token: config.token)

        sseClient?.onConnectionChange = { [weak self] connected in
            guard let self = self else { return }
            if connected {
                self.appState.connectionStatus = .connected
                self.appState.statusText = "Connected"
                self.appState.voiceState = .idle
                print("[CapyOverlay v2] SSE connected")
            } else {
                self.appState.connectionStatus = .connecting
                self.appState.statusText = "Reconnecting..."
                print("[CapyOverlay v2] SSE disconnected — reconnecting...")
            }
        }

        sseClient?.onEvent = { [weak self] event in
            self?.appState.handleSSEEvent(event)
        }

        sseClient?.start()
    }
}
