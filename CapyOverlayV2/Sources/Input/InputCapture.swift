import CoreGraphics
import AppKit
import Foundation

// MARK: - Raw Event Data (extracted synchronously in callback)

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

// MARK: - Input Capture (CGEvent Tap + Event Processing)

class InputCapture {
    private var eventTap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    let screenCapture = ScreenCapture()
    private let baseURL: String
    private let token: String

    // Deduplication & throttling state (accessed from main thread only)
    var lastDHash: UInt64 = 0
    private var lastMouseTime: TimeInterval = 0
    private var lastScrollTime: TimeInterval = 0
    private var pendingTextBuffer: String = ""
    private var textFlushTimer: Timer?

    weak var appState: AppState?

    init(baseURL: String, token: String) {
        self.baseURL = baseURL
        self.token = token
    }

    /// Start the CGEvent tap for macro recording. Returns false if Accessibility permission is missing.
    func startRecording() -> Bool {
        // Pre-warm screen capture
        Task { let _ = await screenCapture.setup() }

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
            callback: inputCaptureCallback,
            userInfo: Unmanaged.passUnretained(self).toOpaque()
        ) else {
            print("[CapyOverlay v2] Failed to create event tap — Accessibility permission needed")
            return false
        }

        eventTap = tap
        runLoopSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), runLoopSource, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)

        print("[CapyOverlay v2] Event tap started")
        return true
    }

    /// Stop the event tap and flush pending text.
    func stopRecording() {
        flushTextBuffer()

        if let tap = eventTap {
            CGEvent.tapEnable(tap: tap, enable: false)
        }
        if let source = runLoopSource {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
        }
        eventTap = nil
        runLoopSource = nil
        lastDHash = 0
        lastMouseTime = 0
        lastScrollTime = 0
        pendingTextBuffer = ""
        textFlushTimer?.invalidate()
        textFlushTimer = nil

        print("[CapyOverlay v2] Event tap stopped")
    }

    /// Process a raw event from the CGEvent callback. Called on main thread.
    func handleRawEvent(_ rawData: RawEventData) {
        // Handle system disabling the tap
        if rawData.eventType == .tapDisabledByTimeout || rawData.eventType == .tapDisabledByUserInput {
            if let tap = eventTap {
                CGEvent.tapEnable(tap: tap, enable: true)
                print("[CapyOverlay v2] Re-enabled event tap after system disable")
            }
            return
        }

        switch rawData.eventType {
        case .leftMouseDown, .rightMouseDown:
            handleMouseEvent(rawData)
        case .leftMouseUp:
            break
        case .keyDown:
            handleKeyEvent(rawData)
        case .scrollWheel:
            handleScrollEvent(rawData)
        default:
            break
        }
    }

    // MARK: - Mouse Events

    private func handleMouseEvent(_ rawData: RawEventData) {
        // Throttle: 100ms between clicks
        if rawData.timestamp - lastMouseTime < 0.1 { return }
        lastMouseTime = rawData.timestamp

        flushTextBuffer()

        let button = rawData.eventType == .rightMouseDown ? "right" : "left"
        let eventType = rawData.clickCount >= 2 ? "double_click" : "click"
        let location = rawData.location

        var modifiers: [String] = []
        if rawData.flags.contains(.maskCommand) { modifiers.append("cmd") }
        if rawData.flags.contains(.maskShift) { modifiers.append("shift") }
        if rawData.flags.contains(.maskAlternate) { modifiers.append("alt") }
        if rawData.flags.contains(.maskControl) { modifiers.append("ctrl") }

        Task.detached(priority: .userInitiated) { [weak self] in
            guard let self = self else { return }
            let axContext = AccessibilityContext.capture()
            if axContext.isSecureField {
                print("[CapyOverlay v2] Skipped click in secure text field")
                return
            }

            var screenshotB64: String? = nil
            if let capture = await self.screenCapture.capture() {
                let hash = ImageHash.calculateDHash(image: capture.image)
                if self.lastDHash == 0 || ImageHash.hammingDistance(hash, self.lastDHash) > 5 {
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
            payload["axContext"] = axContext.dictionary
            if let b64 = screenshotB64 { payload["screenshotBase64"] = b64 }

            await MainActor.run {
                self.appState?.macroStepCount += 1
            }

            self.postEvent(payload: payload)
        }
    }

    // MARK: - Keyboard Events

    private func handleKeyEvent(_ rawData: RawEventData) {
        let keyCode = rawData.keyCode
        let flags = rawData.flags
        let characters = rawData.characters

        var modifiers: [String] = []
        if flags.contains(.maskCommand) { modifiers.append("cmd") }
        if flags.contains(.maskShift) { modifiers.append("shift") }
        if flags.contains(.maskAlternate) { modifiers.append("alt") }
        if flags.contains(.maskControl) { modifiers.append("ctrl") }

        let isCombo = flags.contains(.maskCommand) || flags.contains(.maskControl)
        let specialKeys: Set<Int64> = [36, 48, 51, 53, 117, 123, 124, 125, 126]

        if isCombo || specialKeys.contains(keyCode) {
            flushTextBuffer()

            let keyName = Self.keyCodeToName(Int(keyCode), characters: characters)

            Task.detached(priority: .userInitiated) { [weak self] in
                guard let self = self else { return }
                let axContext = AccessibilityContext.capture()
                if axContext.isSecureField { return }

                var screenshotB64: String? = nil
                if let capture = await self.screenCapture.capture() {
                    let hash = ImageHash.calculateDHash(image: capture.image)
                    if self.lastDHash == 0 || ImageHash.hammingDistance(hash, self.lastDHash) > 5 {
                        screenshotB64 = capture.base64
                        self.lastDHash = hash
                    }
                }

                var payload: [String: Any] = [
                    "type": "key_combo",
                    "key": keyName,
                    "keyCode": Int(keyCode)
                ]
                if !characters.isEmpty { payload["characters"] = characters }
                if !modifiers.isEmpty { payload["modifiers"] = modifiers }
                payload["axContext"] = axContext.dictionary
                if let b64 = screenshotB64 { payload["screenshotBase64"] = b64 }

                await MainActor.run {
                    self.appState?.macroStepCount += 1
                }

                self.postEvent(payload: payload)
            }
        } else if !characters.isEmpty {
            // Buffer regular typing
            let axContext = AccessibilityContext.capture()
            if axContext.isSecureField { return }

            pendingTextBuffer.append(characters)

            textFlushTimer?.invalidate()
            textFlushTimer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: false) { [weak self] _ in
                self?.flushTextBuffer()
            }
        }
    }

    // MARK: - Scroll Events

    private func handleScrollEvent(_ rawData: RawEventData) {
        // Throttle: max 2 per second
        if rawData.timestamp - lastScrollTime < 0.5 { return }
        lastScrollTime = rawData.timestamp

        if abs(rawData.scrollDeltaX) < 1 && abs(rawData.scrollDeltaY) < 1 { return }

        flushTextBuffer()

        let location = rawData.location
        let deltaX = rawData.scrollDeltaX
        let deltaY = rawData.scrollDeltaY

        Task.detached(priority: .userInitiated) { [weak self] in
            guard let self = self else { return }
            let axContext = AccessibilityContext.capture()

            let payload: [String: Any] = [
                "type": "scroll",
                "deltaX": Int(deltaX),
                "deltaY": Int(deltaY),
                "position": ["x": Int(location.x), "y": Int(location.y)],
                "axContext": axContext.dictionary
            ]

            self.postEvent(payload: payload)
        }
    }

    // MARK: - Text Buffer

    func flushTextBuffer() {
        textFlushTimer?.invalidate()
        textFlushTimer = nil

        guard !pendingTextBuffer.isEmpty else { return }
        let text = pendingTextBuffer
        pendingTextBuffer = ""

        Task.detached(priority: .userInitiated) { [weak self] in
            guard let self = self else { return }
            let axContext = AccessibilityContext.capture()

            var screenshotB64: String? = nil
            if let capture = await self.screenCapture.capture() {
                let hash = ImageHash.calculateDHash(image: capture.image)
                if self.lastDHash == 0 || ImageHash.hammingDistance(hash, self.lastDHash) > 5 {
                    screenshotB64 = capture.base64
                    self.lastDHash = hash
                }
            }

            var payload: [String: Any] = [
                "type": "text_input",
                "text": text,
                "axContext": axContext.dictionary
            ]
            if let b64 = screenshotB64 { payload["screenshotBase64"] = b64 }

            await MainActor.run {
                self.appState?.macroStepCount += 1
            }

            self.postEvent(payload: payload)
        }
    }

    // MARK: - HTTP POST

    private func postEvent(payload: [String: Any]) {
        guard let url = URL(string: "\(baseURL)/macro/record/event") else { return }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.timeoutInterval = 10
        request.httpBody = try? JSONSerialization.data(withJSONObject: payload)

        URLSession.shared.dataTask(with: request) { _, _, error in
            if let error = error {
                print("[CapyOverlay v2] Event post failed: \(error.localizedDescription)")
            }
        }.resume()
    }

    // MARK: - Key Code Map

    static func keyCodeToName(_ keyCode: Int, characters: String) -> String {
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
}

// MARK: - C Callback (must be a free function, not a closure)

private func inputCaptureCallback(
    proxy: CGEventTapProxy,
    type: CGEventType,
    event: CGEvent,
    userInfo: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    guard let userInfo = userInfo else { return Unmanaged.passRetained(event) }
    let capture = Unmanaged<InputCapture>.fromOpaque(userInfo).takeUnretainedValue()

    // Extract ALL data synchronously — CGEvent may be invalid after callback returns
    let rawData = RawEventData(
        eventType: type,
        location: event.location,
        flags: event.flags,
        keyCode: event.getIntegerValueField(.keyboardEventKeycode),
        characters: NSEvent(cgEvent: event)?.characters ?? "",
        clickCount: event.getIntegerValueField(.mouseEventClickState),
        scrollDeltaX: event.getIntegerValueField(.scrollWheelEventDeltaAxis2),
        scrollDeltaY: event.getIntegerValueField(.scrollWheelEventDeltaAxis1),
        timestamp: ProcessInfo.processInfo.systemUptime
    )

    DispatchQueue.main.async {
        capture.handleRawEvent(rawData)
    }

    return Unmanaged.passRetained(event)
}
