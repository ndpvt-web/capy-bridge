import AppKit
import ApplicationServices

struct AXContextInfo {
    let app: String
    let appName: String
    let windowTitle: String
    let element: [String: Any]?
    let isSecureField: Bool

    var dictionary: [String: Any] {
        var result: [String: Any] = [
            "app": app,
            "appName": appName,
            "windowTitle": windowTitle
        ]
        if let el = element { result["element"] = el }
        return result
    }
}

class AccessibilityContext {
    /// Capture the current accessibility context: frontmost app, focused window, focused element.
    static func capture() -> AXContextInfo {
        guard let frontApp = NSWorkspace.shared.frontmostApplication else {
            return AXContextInfo(app: "", appName: "Unknown", windowTitle: "", element: nil, isSecureField: false)
        }

        let pid = frontApp.processIdentifier
        let bundleId = frontApp.bundleIdentifier ?? ""
        let appName = frontApp.localizedName ?? "Unknown"
        let appElement = AXUIElementCreateApplication(pid)

        // Get focused window title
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

        // Get focused UI element
        var focusedValue: CFTypeRef?
        var elementDict: [String: Any] = [:]
        var isSecureField = false

        if AXUIElementCopyAttributeValue(appElement, kAXFocusedUIElementAttribute as CFString, &focusedValue) == .success,
           let focusedElement = focusedValue {
            let axElement = focusedElement as! AXUIElement

            // Role (detect secure text fields)
            var roleValue: CFTypeRef?
            if AXUIElementCopyAttributeValue(axElement, kAXRoleAttribute as CFString, &roleValue) == .success,
               let role = roleValue as? String {
                elementDict["role"] = role
                if role == "AXSecureTextField" { isSecureField = true }
            }

            // Title
            var titleVal: CFTypeRef?
            if AXUIElementCopyAttributeValue(axElement, kAXTitleAttribute as CFString, &titleVal) == .success,
               let title = titleVal as? String {
                elementDict["title"] = title
            }

            // Description
            var descVal: CFTypeRef?
            if AXUIElementCopyAttributeValue(axElement, kAXDescriptionAttribute as CFString, &descVal) == .success,
               let desc = descVal as? String {
                elementDict["description"] = desc
            }

            // Position
            var posValue: CFTypeRef?
            if AXUIElementCopyAttributeValue(axElement, kAXPositionAttribute as CFString, &posValue) == .success {
                var point = CGPoint.zero
                if AXValueGetValue(posValue as! AXValue, .cgPoint, &point) {
                    elementDict["position"] = ["x": Int(point.x), "y": Int(point.y)]
                }
            }

            // Size
            var sizeValue: CFTypeRef?
            if AXUIElementCopyAttributeValue(axElement, kAXSizeAttribute as CFString, &sizeValue) == .success {
                var size = CGSize.zero
                if AXValueGetValue(sizeValue as! AXValue, .cgSize, &size) {
                    elementDict["size"] = ["width": Int(size.width), "height": Int(size.height)]
                }
            }
        }

        return AXContextInfo(
            app: bundleId,
            appName: appName,
            windowTitle: windowTitle,
            element: elementDict.isEmpty ? nil : elementDict,
            isSecureField: isSecureField
        )
    }

    /// Check if the current process has accessibility permissions.
    static var isTrusted: Bool {
        return AXIsProcessTrusted()
    }
}
