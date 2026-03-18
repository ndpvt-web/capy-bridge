import AppKit
import SwiftUI
import Combine

class HUDPanel: NSPanel {
    let appState: AppState
    private var heightObserver: AnyCancellable?

    init(appState: AppState) {
        self.appState = appState

        // Position at top-right of active screen (multi-display aware)
        let screen = ScreenHelper.activeScreen
        let screenFrame = screen.visibleFrame
        let width: CGFloat = 340
        let height: CGFloat = 120  // initial, will resize dynamically
        let x = screenFrame.maxX - width - 16
        let y = screenFrame.maxY - height - 16

        let rect = NSRect(x: x, y: y, width: width, height: height)

        super.init(
            contentRect: rect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )

        // Panel behavior
        self.level = .floating
        self.isFloatingPanel = true
        self.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        self.isOpaque = false
        self.backgroundColor = .clear
        self.hasShadow = true
        self.titleVisibility = .hidden
        self.titlebarAppearsTransparent = true
        self.isMovableByWindowBackground = true
        self.hidesOnDeactivate = false

        // Native vibrancy layer
        let visualEffect = NSVisualEffectView(frame: NSRect(origin: .zero, size: rect.size))
        visualEffect.material = .hudWindow
        visualEffect.state = .active
        visualEffect.blendingMode = .behindWindow
        visualEffect.wantsLayer = true
        visualEffect.layer?.cornerRadius = 16
        visualEffect.layer?.masksToBounds = true
        visualEffect.autoresizingMask = [.width, .height]

        // Host the SwiftUI view
        let rootView = HUDRootView(appState: appState)
        let hostingView = NSHostingView(rootView: rootView)
        hostingView.translatesAutoresizingMaskIntoConstraints = false

        visualEffect.addSubview(hostingView)
        NSLayoutConstraint.activate([
            hostingView.topAnchor.constraint(equalTo: visualEffect.topAnchor),
            hostingView.bottomAnchor.constraint(equalTo: visualEffect.bottomAnchor),
            hostingView.leadingAnchor.constraint(equalTo: visualEffect.leadingAnchor),
            hostingView.trailingAnchor.constraint(equalTo: visualEffect.trailingAnchor),
        ])

        self.contentView = visualEffect

        // Observe content height changes and resize panel
        heightObserver = appState.$hudContentHeight
            .debounce(for: .milliseconds(50), scheduler: RunLoop.main)
            .removeDuplicates()
            .sink { [weak self] height in
                self?.resizeToFitContent(height)
            }
    }

    func show() {
        self.orderFrontRegardless()
    }

    // Allow the panel to receive key events
    override var canBecomeKey: Bool { true }

    private func resizeToFitContent(_ contentHeight: CGFloat) {
        let newHeight = min(max(contentHeight, 48), 500)
        let currentFrame = self.frame
        // Keep top edge fixed: top = origin.y + size.height
        let currentTop = currentFrame.origin.y + currentFrame.size.height
        let newY = currentTop - newHeight
        let newFrame = NSRect(
            x: currentFrame.origin.x,
            y: newY,
            width: currentFrame.size.width,
            height: newHeight
        )

        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.2
            context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            self.animator().setFrame(newFrame, display: true)
        }
    }
}
