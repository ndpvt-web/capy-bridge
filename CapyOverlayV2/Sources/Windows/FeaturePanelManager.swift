import AppKit
import SwiftUI
import Combine

// MARK: - Keyable Panel (accepts keyboard input + Escape to close)

class KeyablePanel: NSPanel {
    var onClose: (() -> Void)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func cancelOperation(_ sender: Any?) {
        // Escape key -> close panel
        onClose?()
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { // Escape
            onClose?()
        } else {
            super.keyDown(with: event)
        }
    }
}

// MARK: - Panel Height Preference Key

struct PanelHeightKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

// MARK: - Panel Wrapper (adds close button + reports height)

struct PanelWrapper<Content: View>: View {
    let title: String
    let icon: String
    let iconColor: Color
    let onClose: () -> Void
    let content: () -> Content

    init(title: String, icon: String, iconColor: Color, onClose: @escaping () -> Void, @ViewBuilder content: @escaping () -> Content) {
        self.title = title
        self.icon = icon
        self.iconColor = iconColor
        self.onClose = onClose
        self.content = content
    }

    var body: some View {
        VStack(spacing: 0) {
            // Drag handle
            RoundedRectangle(cornerRadius: 2)
                .fill(Color.white.opacity(0.2))
                .frame(width: 36, height: 4)
                .padding(.top, 8)
                .padding(.bottom, 4)

            content()
        }
        .background(
            GeometryReader { geo in
                Color.clear
                    .preference(key: PanelHeightKey.self, value: geo.size.height)
            }
        )
    }
}

// MARK: - Feature Panel Manager

class FeaturePanelManager {
    private var callPanel: KeyablePanel?
    private var meetingPanel: KeyablePanel?
    private var proxyPanel: KeyablePanel?
    private var macroPanel: KeyablePanel?
    private var callHeightObserver: AnyCancellable?
    private var meetingHeightObserver: AnyCancellable?
    private var proxyHeightObserver: AnyCancellable?
    private var macroHeightObserver: AnyCancellable?

    private let appState: AppState
    private let apiClient: APIClient

    weak var appDelegate: AppDelegate?

    init(appState: AppState, apiClient: APIClient) {
        self.appState = appState
        self.apiClient = apiClient
    }

    // MARK: - Call Agent

    func showCallAgent() {
        if let panel = callPanel {
            panel.orderFrontRegardless()
            panel.makeKey()
            return
        }

        let panel = createFeaturePanel(width: 380, minHeight: 300, maxHeight: 600)

        panel.onClose = { [weak self] in
            self?.appState.openPanels.remove(.call)
        }

        let callView = CallAgentView(
            appState: appState,
            onStart: { [weak self] systemPrompt in
                self?.appDelegate?.startCallAgent(systemPrompt: systemPrompt)
            },
            onStop: { [weak self] in
                self?.appDelegate?.stopCallAgent()
            },
            onConfigUpdate: { [weak self] prompt in
                self?.appDelegate?.updateCallAgentConfig(systemPrompt: prompt)
            }
        )

        setupPanel(panel, with: callView, heightPublisher: nil)
        callPanel = panel
        panel.makeKey()

        // Check if a call session is already active
        Task {
            do {
                let status = try await apiClient.callAgentStatus()
                await MainActor.run {
                    if status.status == "active" {
                        appState.isCallActive = true
                        appState.callSessionId = status.sessionId
                        appState.callHasBlackHole = status.blackhole
                        appState.callTurnCount = status.turnCount
                        appState.callStatus = status.blackhole ? "Active (BlackHole)" : "Active"
                        appDelegate?.startCallSSE()
                    }
                }
            } catch {
                print("[CapyOverlay v2] Call status check failed: \(error)")
            }
        }
    }

    func hideCallAgent() {
        callPanel?.orderOut(nil)
        callPanel = nil
        callHeightObserver = nil
    }

    // MARK: - Meeting Notes

    func showMeetingNotes() {
        if let panel = meetingPanel {
            panel.orderFrontRegardless()
            panel.makeKey()
            return
        }

        let panel = createFeaturePanel(width: 380, minHeight: 250, maxHeight: 600)

        panel.onClose = { [weak self] in
            self?.appState.openPanels.remove(.notes)
        }

        let meetingView = MeetingNotesView(
            appState: appState,
            onStart: { [weak self] title in
                self?.appDelegate?.startMeeting(title: title)
            },
            onStop: { [weak self] in
                self?.appDelegate?.stopMeeting()
            },
            onTitleUpdate: { [weak self] title in
                self?.appDelegate?.updateMeetingTitle(title: title)
            }
        )

        setupPanel(panel, with: meetingView, heightPublisher: nil)
        meetingPanel = panel
        panel.makeKey()

        // Check if a meeting is already active
        Task {
            do {
                let status = try await apiClient.meetingStatus()
                await MainActor.run {
                    if status.recording {
                        appState.isMeetingActive = true
                        appState.meetingTranscript = status.transcript.enumerated().map { idx, text in MeetingTranscriptEntry(chunkIndex: idx, text: text) }
                        if let notes = status.notes {
                            appState.meetingNotes = notes
                        }
                        appState.meetingStatus = "Recording"
                        appState.startMeetingTimer(fromSeconds: status.duration)
                    }
                }
            } catch {
                print("[CapyOverlay v2] Meeting status check failed: \(error)")
            }
        }
    }

    func hideMeetingNotes() {
        meetingPanel?.orderOut(nil)
        meetingPanel = nil
        meetingHeightObserver = nil
    }

    // MARK: - Meeting Proxy

    func showMeetingProxy() {
        if let panel = proxyPanel {
            panel.orderFrontRegardless()
            panel.makeKey()
            return
        }

        let panel = createFeaturePanel(width: 400, minHeight: 280, maxHeight: 650)

        panel.onClose = { [weak self] in
            self?.appState.openPanels.remove(.proxy)
        }

        let proxyView = MeetingProxyView(
            appState: appState,
            onStart: { [weak self] autoPilot, instructions in
                self?.appDelegate?.startProxy(autoPilot: autoPilot, instructions: instructions)
            },
            onStop: { [weak self] in
                self?.appDelegate?.stopProxy()
            },
            onInstructUpdate: { [weak self] instructions in
                self?.appDelegate?.updateProxyInstructions(instructions: instructions)
            },
            onToggleAutopilot: { [weak self] in
                self?.appDelegate?.toggleProxyAutopilot()
            },
            onToggleMute: { [weak self] in
                self?.appDelegate?.toggleProxyMute()
            },
            onGenerate: { [weak self] in
                self?.appDelegate?.proxyGenerate()
            },
            onSend: { [weak self] in
                self?.appDelegate?.proxySend()
            },
            onCancel: { [weak self] in
                self?.appDelegate?.proxyCancel()
            }
        )

        setupPanel(panel, with: proxyView, heightPublisher: nil)
        proxyPanel = panel
        panel.makeKey()

        // Check if proxy is already active
        Task {
            do {
                let status = try await apiClient.proxyStatus()
                await MainActor.run {
                    if status.active {
                        appState.isProxyActive = true
                        appState.proxyMuted = status.muted
                        appState.proxyAutoPilot = status.autoPilot
                        appState.proxyStatus = status.muted ? "Muted" : (status.autoPilot ? "Auto-pilot" : "Active")
                    }
                }
            } catch {
                print("[CapyOverlay v2] Proxy status check failed: \(error)")
            }
        }
    }

    func hideMeetingProxy() {
        proxyPanel?.orderOut(nil)
        proxyPanel = nil
        proxyHeightObserver = nil
    }

    // MARK: - Macro Library

    func showMacroLibrary() {
        if let panel = macroPanel {
            panel.orderFrontRegardless()
            panel.makeKey()
            return
        }

        let panel = createFeaturePanel(width: 380, minHeight: 300, maxHeight: 600)

        panel.onClose = { [weak self] in
            self?.appState.openPanels.remove(.macros)
        }

        let macroView = MacroLibraryView(
            appState: appState,
            onRun: { [weak self] id in
                self?.appDelegate?.runMacro(id: id)
            },
            onDelete: { [weak self] id in
                self?.appDelegate?.deleteMacro(id: id)
            },
            onRefresh: { [weak self] in
                self?.appDelegate?.loadMacroList()
            }
        )

        setupPanel(panel, with: macroView, heightPublisher: nil)
        macroPanel = panel
        panel.makeKey()

        // Load macro list
        appDelegate?.loadMacroList()
    }

    func hideMacroLibrary() {
        macroPanel?.orderOut(nil)
        macroPanel = nil
        macroHeightObserver = nil
    }

    // MARK: - Hide All

    func hideAll() {
        hideCallAgent()
        hideMeetingNotes()
        hideMeetingProxy()
        hideMacroLibrary()
    }

    // MARK: - Panel Helpers

    private func setupPanel<V: View>(_ panel: KeyablePanel, with view: V, heightPublisher: AnyPublisher<CGFloat, Never>?) {
        let hostingView = NSHostingView(rootView: view)
        hostingView.translatesAutoresizingMaskIntoConstraints = false

        let visualEffect = NSVisualEffectView(frame: panel.contentView!.bounds)
        visualEffect.material = .hudWindow
        visualEffect.state = .active
        visualEffect.blendingMode = .behindWindow
        visualEffect.wantsLayer = true
        visualEffect.layer?.cornerRadius = 12
        visualEffect.layer?.masksToBounds = true
        visualEffect.autoresizingMask = [.width, .height]

        visualEffect.addSubview(hostingView)
        NSLayoutConstraint.activate([
            hostingView.topAnchor.constraint(equalTo: visualEffect.topAnchor),
            hostingView.bottomAnchor.constraint(equalTo: visualEffect.bottomAnchor),
            hostingView.leadingAnchor.constraint(equalTo: visualEffect.leadingAnchor),
            hostingView.trailingAnchor.constraint(equalTo: visualEffect.trailingAnchor),
        ])

        panel.contentView = visualEffect
        panel.orderFrontRegardless()

        // Let the hosting view determine the panel height
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
            let fittingSize = hostingView.fittingSize
            let currentFrame = panel.frame
            let minH = panel.minSize.height
            let maxH = panel.maxSize.height
            let newH = min(max(fittingSize.height, minH), maxH)
            let newFrame = NSRect(
                x: currentFrame.origin.x,
                y: currentFrame.origin.y + currentFrame.height - newH,
                width: currentFrame.width,
                height: newH
            )
            panel.setFrame(newFrame, display: true)
        }
    }

    private func createFeaturePanel(width: CGFloat, minHeight: CGFloat, maxHeight: CGFloat) -> KeyablePanel {
        let screen = ScreenHelper.activeScreen
        let screenFrame = screen.visibleFrame
        let height = minHeight
        let x = screenFrame.midX - width / 2
        let y = screenFrame.midY - height / 2

        let rect = NSRect(x: x, y: y, width: width, height: height)

        let panel = KeyablePanel(
            contentRect: rect,
            styleMask: [.borderless, .nonactivatingPanel, .resizable],
            backing: .buffered,
            defer: false
        )

        panel.level = .floating
        panel.isFloatingPanel = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isMovableByWindowBackground = true
        panel.hidesOnDeactivate = false
        panel.minSize = NSSize(width: width, height: minHeight)
        panel.maxSize = NSSize(width: width + 100, height: maxHeight)

        return panel
    }
}
