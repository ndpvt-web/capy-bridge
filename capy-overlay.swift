/**
 * CapyOverlay — Native macOS Floating Voice Assistant Panel
 *
 * Compiles with:
 *   swiftc -O -o CapyOverlay capy-overlay.swift \
 *     -framework Cocoa -framework WebKit \
 *     -framework ApplicationServices -framework CoreGraphics \
 *     -framework ScreenCaptureKit
 *
 * Phase 2 additions:
 *   - CGEvent tap for system-wide input capture (mouse, keyboard, scroll)
 *   - Screenshot capture via ScreenCaptureKit (macOS 15 compatible)
 *   - dHash perceptual hashing for screenshot deduplication
 *   - AX accessibility context extraction per captured action
 *   - HTTP POST to capy-bridge /macro/record/event endpoint
 *   - Webkit bridge: startRecording / stopRecording actions from JS
 */

import Cocoa
import WebKit
import ApplicationServices
import ScreenCaptureKit

// ============================================================
// ARGUMENT PARSING
// ============================================================

func parseArgs() -> (host: String, token: String) {
    let args = CommandLine.arguments
    var host = ProcessInfo.processInfo.environment["CAPY_HOST"] ?? "localhost:7888"
    var token = ProcessInfo.processInfo.environment["CAPY_TOKEN"] ?? ""

    var i = 1
    while i < args.count {
        switch args[i] {
        case "--host" where i + 1 < args.count:
            host = args[i + 1]; i += 2
        case "--token" where i + 1 < args.count:
            token = args[i + 1]; i += 2
        default:
            i += 1
        }
    }
    return (host, token)
}

let config = parseArgs()

// ============================================================
// DHASH — Perceptual image hashing for change detection
// ============================================================

func calculateDHash(image: CGImage) -> UInt64 {
    let targetW = 9
    let targetH = 8

    guard let ctx = CGContext(
        data: nil,
        width: targetW,
        height: targetH,
        bitsPerComponent: 8,
        bytesPerRow: targetW,
        space: CGColorSpaceCreateDeviceGray(),
        bitmapInfo: CGImageAlphaInfo.none.rawValue
    ) else { return 0 }

    ctx.interpolationQuality = .medium
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))

    guard let data = ctx.data else { return 0 }
    let pixels = data.bindMemory(to: UInt8.self, capacity: targetW * targetH)

    var hash: UInt64 = 0
    for row in 0..<targetH {
        for col in 0..<(targetW - 1) {
            let idx = row * targetW + col
            if pixels[idx] > pixels[idx + 1] {
                hash |= 1 << (row * 8 + col)
            }
        }
    }
    return hash
}

func hammingDistance(_ a: UInt64, _ b: UInt64) -> Int {
    return (a ^ b).nonzeroBitCount
}

// ============================================================
// ACCESSIBILITY CONTEXT EXTRACTION
// ============================================================

func captureAXContext() -> [String: Any] {
    guard let frontApp = NSWorkspace.shared.frontmostApplication else {
        return ["app": "", "appName": "Unknown", "windowTitle": ""]
    }

    let pid = frontApp.processIdentifier
    let bundleId = frontApp.bundleIdentifier ?? ""
    let appName = frontApp.localizedName ?? "Unknown"
    let appElement = AXUIElementCreateApplication(pid)

    var windowTitle = ""
    var windowValue: CFTypeRef?
    if AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &windowValue) == .success,
       let windowElement = windowValue {
        var titleValue: CFTypeRef?
        if AXUIElementCopyAttributeValue(windowElement as! AXUIElement, kAXTitleAttribute as CFString, &titleValue) == .success,
           let title = titleValue as? String {
            windowTitle = title
        }
    }

    var focusedValue: CFTypeRef?
    var elementDict: [String: Any] = [:]
    var isSecureField = false

    if AXUIElementCopyAttributeValue(appElement, kAXFocusedUIElementAttribute as CFString, &focusedValue) == .success,
       let focusedElement = focusedValue {
        let axElement = focusedElement as! AXUIElement

        var roleValue: CFTypeRef?
        if AXUIElementCopyAttributeValue(axElement, kAXRoleAttribute as CFString, &roleValue) == .success,
           let role = roleValue as? String {
            elementDict["role"] = role
            if role == "AXSecureTextField" { isSecureField = true }
        }

        var titleVal: CFTypeRef?
        if AXUIElementCopyAttributeValue(axElement, kAXTitleAttribute as CFString, &titleVal) == .success,
           let title = titleVal as? String {
            elementDict["title"] = title
        }

        var descVal: CFTypeRef?
        if AXUIElementCopyAttributeValue(axElement, kAXDescriptionAttribute as CFString, &descVal) == .success,
           let desc = descVal as? String {
            elementDict["description"] = desc
        }

        var posValue: CFTypeRef?
        if AXUIElementCopyAttributeValue(axElement, kAXPositionAttribute as CFString, &posValue) == .success {
            var point = CGPoint.zero
            if AXValueGetValue(posValue as! AXValue, .cgPoint, &point) {
                elementDict["position"] = ["x": Int(point.x), "y": Int(point.y)]
            }
        }

        var sizeValue: CFTypeRef?
        if AXUIElementCopyAttributeValue(axElement, kAXSizeAttribute as CFString, &sizeValue) == .success {
            var size = CGSize.zero
            if AXValueGetValue(sizeValue as! AXValue, .cgSize, &size) {
                elementDict["size"] = ["width": Int(size.width), "height": Int(size.height)]
            }
        }
    }

    var result: [String: Any] = [
        "app": bundleId,
        "appName": appName,
        "windowTitle": windowTitle
    ]
    if !elementDict.isEmpty { result["element"] = elementDict }
    result["_isSecureField"] = isSecureField
    return result
}

// ============================================================
// SCREENSHOT CAPTURE (ScreenCaptureKit — macOS 12.3+)
// ============================================================

/// Cached SCContentFilter for the main display.
/// Rebuilt if nil (first capture or after display change).
var cachedSCFilter: SCContentFilter?
var cachedSCConfig: SCStreamConfiguration?

func setupScreenCapture() async -> Bool {
    // Check if screen recording permission is already granted BEFORE triggering the prompt
    if #available(macOS 14.0, *) {
        if !CGPreflightScreenCaptureAccess() {
            print("[Macro] Screen recording permission not granted — skipping ScreenCaptureKit (no prompt)")
            return false
        }
    }
    // If we already have a cached filter, reuse it (avoid re-prompting)
    if cachedSCFilter != nil && cachedSCConfig != nil {
        return true
    }
    do {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let display = content.displays.first else {
            print("[Macro] No display found for ScreenCaptureKit")
            return false
        }

        cachedSCFilter = SCContentFilter(display: display, excludingWindows: [])

        let cfg = SCStreamConfiguration()
        // Capture at reduced resolution for size (max 1280px wide)
        let scale = min(1.0, 1280.0 / Double(display.width))
        cfg.width = Int(Double(display.width) * scale)
        cfg.height = Int(Double(display.height) * scale)
        cfg.scalesToFit = true
        cfg.showsCursor = false
        cachedSCConfig = cfg

        print("[Macro] ScreenCaptureKit configured: \(cfg.width)x\(cfg.height)")
        return true
    } catch {
        print("[Macro] ScreenCaptureKit setup error: \(error)")
        return false
    }
}

func captureScreenshotAsync() async -> (base64: String, image: CGImage)? {
    // Ensure filter is ready
    if cachedSCFilter == nil || cachedSCConfig == nil {
        let ok = await setupScreenCapture()
        if !ok { return nil }
    }

    guard let filter = cachedSCFilter, let cfg = cachedSCConfig else { return nil }

    do {
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
        let bitmapRep = NSBitmapImageRep(cgImage: image)
        guard let jpegData = bitmapRep.representation(using: .jpeg, properties: [.compressionFactor: 0.6]) else { return nil }
        return (base64: jpegData.base64EncodedString(), image: image)
    } catch {
        // Filter may be stale (display changed), retry once
        cachedSCFilter = nil
        cachedSCConfig = nil
        print("[Macro] Screenshot failed, retrying after filter reset: \(error)")
        return nil
    }
}

// ============================================================
// HTTP EVENT POSTING
// ============================================================

func postEvent(host: String, token: String, payload: [String: Any]) {
    guard let url = URL(string: "http://\(host)/macro/record/event") else { return }

    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.timeoutInterval = 10

    do {
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
    } catch {
        print("[Macro] JSON serialization failed: \(error)")
        return
    }

    URLSession.shared.dataTask(with: request) { data, response, error in
        if let error = error {
            print("[Macro] POST failed: \(error.localizedDescription)")
            return
        }
        if let httpResp = response as? HTTPURLResponse, httpResp.statusCode >= 400 {
            let body = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            print("[Macro] POST error \(httpResp.statusCode): \(body)")
        }
    }.resume()
}

// ============================================================
// RAW EVENT DATA — Extracted synchronously in CGEvent callback
// ============================================================

struct RawEventData {
    let eventType: CGEventType
    let location: CGPoint
    let flags: CGEventFlags
    let keyCode: Int64
    let characters: String
    let clickCount: Int64
    let scrollDeltaX: Int64
    let scrollDeltaY: Int64
    let timestamp: TimeInterval
}

// ============================================================
// CGEVENT TAP CALLBACK (free function — C-compatible)
// ============================================================

func eventTapCallback(
    proxy: CGEventTapProxy,
    type: CGEventType,
    event: CGEvent,
    userInfo: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    guard let userInfo = userInfo else {
        return Unmanaged.passRetained(event)
    }

    let delegate = Unmanaged<OverlayDelegate>.fromOpaque(userInfo).takeUnretainedValue()

    // Handle tap disabled events (system can disable taps under load)
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if let tap = delegate.eventTap {
            CGEvent.tapEnable(tap: tap, enable: true)
            print("[Macro] Re-enabled event tap after system disable")
        }
        return Unmanaged.passRetained(event)
    }

    // Extract ALL raw data synchronously (CGEvent may be invalid after callback returns)
    var characters = ""
    if type == .keyDown {
        if let nsEvent = NSEvent(cgEvent: event) {
            characters = nsEvent.characters ?? ""
        }
    }

    let rawData = RawEventData(
        eventType: type,
        location: event.location,
        flags: event.flags,
        keyCode: event.getIntegerValueField(.keyboardEventKeycode),
        characters: characters,
        clickCount: type == .leftMouseDown ? event.getIntegerValueField(.mouseEventClickState) : 0,
        scrollDeltaX: type == .scrollWheel ? event.getIntegerValueField(.scrollWheelEventDeltaAxis2) : 0,
        scrollDeltaY: type == .scrollWheel ? event.getIntegerValueField(.scrollWheelEventDeltaAxis1) : 0,
        timestamp: ProcessInfo.processInfo.systemUptime
    )

    delegate.handleCapturedEvent(rawData: rawData)
    return Unmanaged.passRetained(event)
}

// ============================================================
// KEYABLE PANEL — Custom NSPanel that accepts keyboard input
// ============================================================

class KeyablePanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}

// ============================================================
// APPLICATION DELEGATE
// ============================================================

class OverlayDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKScriptMessageHandler {
    var panel: KeyablePanel!
    var webView: WKWebView!
    var vibrancy: NSVisualEffectView!

    let defaultWidth: CGFloat = 360
    let defaultHeight: CGFloat = 520
    let pillWidth: CGFloat = 130
    let pillHeight: CGFloat = 36

    var expandedFrame: NSRect = .zero
    var isCollapsed = false

    // --- Phase 2: Macro Recording ---
    var eventTap: CFMachPort?
    var runLoopSource: CFRunLoopSource?
    var isRecordingMacro: Bool = false
    var recordingToken: String = ""
    var recordingHost: String = "localhost:7888"
    nonisolated(unsafe) var lastDHash: UInt64 = 0
    var lastMouseTime: TimeInterval = 0
    var lastScrollTime: TimeInterval = 0
    var pendingTextBuffer: String = ""
    var textFlushTimer: Timer?
    /// Serial queue for async event processing (screenshot + AX + POST)
    let recordingQueue = DispatchQueue(label: "com.capy.macroRecording", qos: .userInitiated)

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let screen = NSScreen.main else {
            print("[CapyOverlay] FATAL: No main screen detected")
            NSApp.terminate(nil)
            return
        }

        let visibleFrame = screen.visibleFrame
        let panelX = visibleFrame.maxX - defaultWidth - 16
        let panelY = visibleFrame.maxY - defaultHeight - 8
        let frame = NSRect(x: panelX, y: panelY, width: defaultWidth, height: defaultHeight)

        panel = KeyablePanel(
            contentRect: frame,
            styleMask: [.borderless, .resizable, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.becomesKeyOnlyIfNeeded = false
        panel.level = .floating
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isMovableByWindowBackground = true
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [
            .canJoinAllSpaces,
            .fullScreenAuxiliary,
            .stationary
        ]
        panel.animationBehavior = .utilityWindow

        panel.minSize = NSSize(width: 280, height: 200)
        panel.maxSize = NSSize(width: 600, height: 900)

        // ---- NSVisualEffectView ----
        vibrancy = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: defaultWidth, height: defaultHeight))
        vibrancy.material = .hudWindow
        vibrancy.blendingMode = .behindWindow
        vibrancy.state = .active
        vibrancy.wantsLayer = true
        vibrancy.layer?.cornerRadius = 14
        vibrancy.layer?.masksToBounds = true
        vibrancy.autoresizingMask = [.width, .height]

        // ---- WKWebView ----
        let wkConfig = WKWebViewConfiguration()
        wkConfig.preferences.setValue(true, forKey: "developerExtrasEnabled")
        wkConfig.userContentController.add(self, name: "overlay")

        webView = WKWebView(frame: vibrancy.bounds, configuration: wkConfig)
        webView.navigationDelegate = self
        webView.autoresizingMask = [.width, .height]
        webView.setValue(false, forKey: "drawsBackground")

        let urlStr = "http://\(config.host)/voice/overlay?token=\(config.token)&native=1"
        if let url = URL(string: urlStr) {
            webView.load(URLRequest(url: url))
            print("[CapyOverlay] Loading overlay from: \(urlStr)")
        } else {
            print("[CapyOverlay] FATAL: Invalid URL: \(urlStr)")
            NSApp.terminate(nil)
            return
        }

        vibrancy.addSubview(webView)
        panel.contentView = vibrancy

        // ---- Edit Menu (required for Cmd+C/V/X/A to work in WKWebView within NSPanel) ----
        let mainMenu = NSMenu()
        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)
        NSApp.mainMenu = mainMenu

        panel.orderFront(nil)
        expandedFrame = panel.frame

        print("[CapyOverlay] Native overlay active at (\(Int(panelX)), \(Int(panelY)))")
        print("[CapyOverlay] Edit menu enabled (Cmd+C/V/X/A)")
        print("[CapyOverlay] Macro recording bridge ready (CGEvent tap + ScreenCaptureKit)")

        // Pre-warm ScreenCaptureKit filter on launch
        Task {
            let _ = await setupScreenCapture()
        }
    }

    // ============================================================
    // WKScriptMessageHandler
    // ============================================================

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }

        switch action {
        case "collapse":
            collapseToTab()
        case "expand":
            expandFromTab()
        case "move":
            if let dx = body["dx"] as? CGFloat, let dy = body["dy"] as? CGFloat {
                var frame = panel.frame
                frame.origin.x += dx
                frame.origin.y -= dy
                panel.setFrame(frame, display: true)
            }
        case "resize":
            if let height = body["height"] as? CGFloat, !isCollapsed {
                let clampedHeight = max(56, min(height, defaultHeight))
                var frame = panel.frame
                let oldTop = frame.maxY
                frame.size.height = clampedHeight
                frame.origin.y = oldTop - clampedHeight
                expandedFrame = frame
                NSAnimationContext.runAnimationGroup({ ctx in
                    ctx.duration = 0.08
                    ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                    panel.animator().setFrame(frame, display: true)
                })
            }
        case "startRecording":
            let token = body["token"] as? String ?? config.token
            let host = body["host"] as? String ?? config.host
            startEventTap(token: token, host: host)
        case "stopRecording":
            stopEventTap()
        default:
            break
        }
    }

    // ============================================================
    // MACRO RECORDING — CGEvent Tap Management
    // ============================================================

    func startEventTap(token: String, host: String) {
        guard !isRecordingMacro else {
            print("[Macro] Already recording, ignoring start request")
            return
        }

        recordingToken = token
        recordingHost = host
        lastDHash = 0
        lastMouseTime = 0
        lastScrollTime = 0
        pendingTextBuffer = ""

        let trusted = AXIsProcessTrusted()
        if !trusted {
            print("[Macro] WARNING: Accessibility not granted. CGEvent tap may fail.")
        }

        let eventMask: CGEventMask = (
            (1 << CGEventType.leftMouseDown.rawValue) |
            (1 << CGEventType.leftMouseUp.rawValue) |
            (1 << CGEventType.rightMouseDown.rawValue) |
            (1 << CGEventType.keyDown.rawValue) |
            (1 << CGEventType.scrollWheel.rawValue)
        )

        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: eventMask,
            callback: eventTapCallback,
            userInfo: Unmanaged.passUnretained(self).toOpaque()
        ) else {
            print("[Macro] FATAL: Failed to create CGEvent tap. Check Accessibility permissions.")
            return
        }

        eventTap = tap

        let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        runLoopSource = source
        CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)

        isRecordingMacro = true
        print("[Macro] CGEvent tap started — recording input events")
    }

    func stopEventTap() {
        guard isRecordingMacro else { return }

        flushTextBuffer()

        if let tap = eventTap {
            CGEvent.tapEnable(tap: tap, enable: false)
        }
        if let source = runLoopSource {
            CFRunLoopRemoveSource(CFRunLoopGetCurrent(), source, .commonModes)
        }
        eventTap = nil
        runLoopSource = nil
        isRecordingMacro = false
        lastDHash = 0

        print("[Macro] CGEvent tap stopped")
    }

    // ============================================================
    // MACRO RECORDING — Event Processing
    // ============================================================

    func handleCapturedEvent(rawData: RawEventData) {
        guard isRecordingMacro else { return }

        switch rawData.eventType {
        case .leftMouseDown, .leftMouseUp, .rightMouseDown:
            handleMouseEvent(rawData: rawData)
        case .keyDown:
            handleKeyEvent(rawData: rawData)
        case .scrollWheel:
            handleScrollEvent(rawData: rawData)
        default:
            break
        }
    }

    // --- Mouse Events ---
    private func handleMouseEvent(rawData: RawEventData) {
        if rawData.eventType == .leftMouseUp { return }

        // Throttle: ignore clicks within 100ms
        if rawData.timestamp - lastMouseTime < 0.1 { return }
        lastMouseTime = rawData.timestamp

        flushTextBuffer()

        let button = rawData.eventType == .rightMouseDown ? "right" : "left"
        let eventType = rawData.clickCount >= 2 ? "double_click" : "click"

        var modifiers: [String] = []
        if rawData.flags.contains(.maskCommand) { modifiers.append("cmd") }
        if rawData.flags.contains(.maskShift) { modifiers.append("shift") }
        if rawData.flags.contains(.maskAlternate) { modifiers.append("alt") }
        if rawData.flags.contains(.maskControl) { modifiers.append("ctrl") }

        let location = rawData.location
        let host = recordingHost
        let token = recordingToken

        // Dispatch heavy work (AX + screenshot + POST) asynchronously
        Task.detached(priority: .userInitiated) { [weak self] in
            guard let self = self else { return }

            let axContext = captureAXContext()
            if axContext["_isSecureField"] as? Bool == true {
                print("[Macro] Skipped click in secure text field")
                return
            }

            // Screenshot via ScreenCaptureKit
            var screenshotB64: String? = nil
            if let capture = await captureScreenshotAsync() {
                let hash = calculateDHash(image: capture.image)
                if self.lastDHash == 0 || hammingDistance(hash, self.lastDHash) > 5 {
                    screenshotB64 = capture.base64
                    self.lastDHash = hash
                }
            }

            var payload: [String: Any] = [
                "type": eventType,
                "position": ["x": Int(location.x), "y": Int(location.y)],
                "button": button
            ]
            if !modifiers.isEmpty { payload["modifiers"] = modifiers }

            var cleanAX = axContext
            cleanAX.removeValue(forKey: "_isSecureField")
            payload["axContext"] = cleanAX

            if let b64 = screenshotB64 { payload["screenshotBase64"] = b64 }

            postEvent(host: host, token: token, payload: payload)
        }
    }

    // --- Keyboard Events ---
    private func handleKeyEvent(rawData: RawEventData) {
        let keyCode = rawData.keyCode
        let flags = rawData.flags
        let characters = rawData.characters

        var modifiers: [String] = []
        if flags.contains(.maskCommand) { modifiers.append("cmd") }
        if flags.contains(.maskShift) { modifiers.append("shift") }
        if flags.contains(.maskAlternate) { modifiers.append("alt") }
        if flags.contains(.maskControl) { modifiers.append("ctrl") }

        let isCombo = flags.contains(.maskCommand) || flags.contains(.maskControl)

        // Special keys that are always key_combo (even without modifiers)
        let specialKeys: Set<Int64> = [36, 48, 51, 53, 117, 123, 124, 125, 126]

        if isCombo || specialKeys.contains(keyCode) {
            flushTextBuffer()

            let keyName = keyCodeToName(Int(keyCode), characters: characters)
            let host = recordingHost
            let token = recordingToken

            Task.detached(priority: .userInitiated) { [weak self] in
                guard let self = self else { return }

                let axContext = captureAXContext()
                if axContext["_isSecureField"] as? Bool == true { return }

                var screenshotB64: String? = nil
                if let capture = await captureScreenshotAsync() {
                    let hash = calculateDHash(image: capture.image)
                    if self.lastDHash == 0 || hammingDistance(hash, self.lastDHash) > 5 {
                        screenshotB64 = capture.base64
                        self.lastDHash = hash
                    }
                }

                var payload: [String: Any] = [
                    "type": "key_combo",
                    "key": keyName,
                    "keyCode": Int(keyCode),
                    "modifiers": modifiers
                ]
                if !characters.isEmpty { payload["characters"] = characters }

                var cleanAX = axContext
                cleanAX.removeValue(forKey: "_isSecureField")
                payload["axContext"] = cleanAX

                if let b64 = screenshotB64 { payload["screenshotBase64"] = b64 }

                postEvent(host: host, token: token, payload: payload)
            }
        } else if !characters.isEmpty {
            // Buffer regular text input — flush after 500ms idle
            // Privacy check synchronously (fast check for text input)
            let axContext = captureAXContext()
            if axContext["_isSecureField"] as? Bool == true { return }

            pendingTextBuffer.append(characters)

            textFlushTimer?.invalidate()
            textFlushTimer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: false) { [weak self] _ in
                self?.flushTextBuffer()
            }
        }
    }

    /// Flush buffered text as a single text_input event
    private func flushTextBuffer() {
        guard !pendingTextBuffer.isEmpty else { return }

        let text = pendingTextBuffer
        pendingTextBuffer = ""
        textFlushTimer?.invalidate()
        textFlushTimer = nil

        let host = recordingHost
        let token = recordingToken

        Task.detached(priority: .userInitiated) { [weak self] in
            guard let self = self else { return }

            let axContext = captureAXContext()
            var cleanAX = axContext
            cleanAX.removeValue(forKey: "_isSecureField")

            var screenshotB64: String? = nil
            if let capture = await captureScreenshotAsync() {
                let hash = calculateDHash(image: capture.image)
                if self.lastDHash == 0 || hammingDistance(hash, self.lastDHash) > 5 {
                    screenshotB64 = capture.base64
                    self.lastDHash = hash
                }
            }

            var payload: [String: Any] = [
                "type": "text_input",
                "text": text,
                "axContext": cleanAX
            ]
            if let b64 = screenshotB64 { payload["screenshotBase64"] = b64 }

            postEvent(host: host, token: token, payload: payload)
        }
    }

    // --- Scroll Events ---
    private func handleScrollEvent(rawData: RawEventData) {
        // Throttle: max 2 per second
        if rawData.timestamp - lastScrollTime < 0.5 { return }
        lastScrollTime = rawData.timestamp

        if abs(rawData.scrollDeltaX) < 1 && abs(rawData.scrollDeltaY) < 1 { return }

        flushTextBuffer()

        let location = rawData.location
        let deltaX = rawData.scrollDeltaX
        let deltaY = rawData.scrollDeltaY
        let host = recordingHost
        let token = recordingToken

        Task.detached(priority: .userInitiated) {
            let axContext = captureAXContext()
            var cleanAX = axContext
            cleanAX.removeValue(forKey: "_isSecureField")

            let payload: [String: Any] = [
                "type": "scroll",
                "deltaX": Int(deltaX),
                "deltaY": Int(deltaY),
                "position": ["x": Int(location.x), "y": Int(location.y)],
                "axContext": cleanAX
            ]

            postEvent(host: host, token: token, payload: payload)
        }
    }

    // ============================================================
    // KEY CODE -> NAME MAPPING
    // ============================================================

    private func keyCodeToName(_ keyCode: Int, characters: String) -> String {
        let keyMap: [Int: String] = [
            0: "a", 1: "s", 2: "d", 3: "f", 4: "h", 5: "g", 6: "z", 7: "x",
            8: "c", 9: "v", 11: "b", 12: "q", 13: "w", 14: "e", 15: "r",
            16: "y", 17: "t", 18: "1", 19: "2", 20: "3", 21: "4", 22: "6",
            23: "5", 24: "=", 25: "9", 26: "7", 27: "-", 28: "8", 29: "0",
            30: "]", 31: "o", 32: "u", 33: "[", 34: "i", 35: "p",
            36: "return", 37: "l", 38: "j", 39: "'", 40: "k", 41: ";",
            42: "\\", 43: ",", 44: "/", 45: "n", 46: "m", 47: ".",
            48: "tab", 49: "space", 50: "`", 51: "delete", 53: "escape",
            96: "f5", 97: "f6", 98: "f7", 99: "f3", 100: "f8", 101: "f9",
            103: "f11", 105: "f13", 107: "f14", 109: "f10", 111: "f12",
            113: "f15", 115: "home", 116: "pageup", 117: "forwarddelete",
            118: "f4", 119: "end", 120: "f2", 121: "pagedown", 122: "f1",
            123: "left", 124: "right", 125: "down", 126: "up"
        ]

        if let name = keyMap[keyCode] { return name }
        if !characters.isEmpty { return characters }
        return "key\(keyCode)"
    }

    // ============================================================
    // COLLAPSE / EXPAND
    // ============================================================

    private func collapseToTab() {
        guard !isCollapsed else { return }
        isCollapsed = true
        expandedFrame = panel.frame

        let pillX = expandedFrame.maxX - pillWidth
        let pillY = expandedFrame.maxY - pillHeight
        let pillFrame = NSRect(x: pillX, y: pillY, width: pillWidth, height: pillHeight)

        panel.minSize = NSSize(width: pillWidth, height: pillHeight)
        vibrancy.layer?.cornerRadius = pillHeight / 2.0
        panel.hasShadow = true

        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.28
            ctx.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            panel.animator().setFrame(pillFrame, display: true)
            panel.animator().alphaValue = 1.0
        })
        print("[CapyOverlay] Collapsed to pill")
    }

    private func expandFromTab() {
        guard isCollapsed else { return }
        isCollapsed = false

        panel.minSize = NSSize(width: 280, height: 200)
        panel.maxSize = NSSize(width: 600, height: 900)
        vibrancy.layer?.cornerRadius = 14
        panel.hasShadow = true

        let currentFrame = panel.frame
        let w = expandedFrame.width
        let h = expandedFrame.height
        let targetX = currentFrame.maxX - w
        let targetY = currentFrame.maxY - h
        let targetFrame = NSRect(x: targetX, y: targetY, width: w, height: h)

        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.28
            ctx.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            panel.animator().setFrame(targetFrame, display: true)
        })

        expandedFrame = targetFrame
        print("[CapyOverlay] Expanded from pill")
    }

    // ---- Resilience ----
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        print("[CapyOverlay] Navigation error: \(error.localizedDescription)")
        scheduleReload()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        print("[CapyOverlay] Load error: \(error.localizedDescription) — retrying in 3s")
        scheduleReload()
    }

    private func scheduleReload() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) { [weak self] in
            guard let self = self else { return }
            let urlStr = "http://\(config.host)/voice/overlay?token=\(config.token)&native=1"
            if let url = URL(string: urlStr) {
                self.webView.load(URLRequest(url: url))
                print("[CapyOverlay] Retrying connection...")
            }
        }
    }
}

// ============================================================
// MAIN
// ============================================================
let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let delegate = OverlayDelegate()
app.delegate = delegate
app.run()