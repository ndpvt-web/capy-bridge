import AppKit

class GlobalHotkeys {
    var onToggleHUD: (() -> Void)?
    var onToggleRecording: (() -> Void)?
    var onToggleMacros: (() -> Void)?

    private var globalMonitor: Any?
    private var localMonitor: Any?

    func start() {
        // Global: fires when other apps are focused (requires Accessibility permission)
        globalMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] event in
            self?.handleKeyEvent(event)
        }

        // Local: fires when our app has focus
        localMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            self?.handleKeyEvent(event)
            return event
        }

        print("[CapyOverlay v2] Global hotkeys registered:")
        print("[CapyOverlay v2]   Ctrl+Option+C  →  Toggle HUD")
        print("[CapyOverlay v2]   Ctrl+Option+R  →  Toggle Recording")
        print("[CapyOverlay v2]   Ctrl+Option+M  →  Toggle Macros")
    }

    func stop() {
        if let m = globalMonitor { NSEvent.removeMonitor(m) }
        if let m = localMonitor { NSEvent.removeMonitor(m) }
        globalMonitor = nil
        localMonitor = nil
    }

    private func handleKeyEvent(_ event: NSEvent) {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)

        // Ctrl+Option+C (keyCode 8): Toggle HUD
        if flags == [.control, .option] && event.keyCode == 8 {
            DispatchQueue.main.async { [weak self] in self?.onToggleHUD?() }
        }

        // Ctrl+Option+R (keyCode 15): Toggle macro recording
        if flags == [.control, .option] && event.keyCode == 15 {
            DispatchQueue.main.async { [weak self] in self?.onToggleRecording?() }
        }

        // Ctrl+Option+M (keyCode 46): Toggle macro library
        if flags == [.control, .option] && event.keyCode == 46 {
            DispatchQueue.main.async { [weak self] in self?.onToggleMacros?() }
        }
    }
}
