#!/usr/bin/env swift
/**
 * capy-ax.swift - Native macOS Accessibility API CLI tool
 *
 * Provides direct AX queries without osascript, bypassing TCC issues.
 * Compile: swiftc capy-ax.swift -framework Cocoa -O -o capy-ax
 * Usage:
 *   capy-ax clickable              -- list clickable elements with coordinates
 *   capy-ax tree [maxDepth]        -- full AX element tree
 *   capy-ax text-fields            -- list text input fields
 *   capy-ax click "title" [role]   -- click element by title match
 *   capy-ax focused                -- info about focused element
 *   capy-ax frontapp               -- frontmost app info
 *
 * Output: JSON to stdout
 * Requires: Accessibility permission for this binary in System Settings
 */

import Cocoa
import Foundation

// MARK: - AX Helpers

func getSystemWideElement() -> AXUIElement {
    return AXUIElementCreateSystemWide()
}

func getFocusedApp() -> AXUIElement? {
    // Try AX system-wide focused app first
    let systemWide = getSystemWideElement()
    var focusedApp: AnyObject?
    let err = AXUIElementCopyAttributeValue(systemWide, kAXFocusedApplicationAttribute as CFString, &focusedApp)
    if err == .success {
        return (focusedApp as! AXUIElement)
    }
    // Fallback: use NSWorkspace to get frontmost app PID, then create AX element
    if let frontApp = NSWorkspace.shared.frontmostApplication {
        return AXUIElementCreateApplication(frontApp.processIdentifier)
    }
    return nil
}

func getAttribute(_ element: AXUIElement, _ attr: String) -> AnyObject? {
    var value: AnyObject?
    let err = AXUIElementCopyAttributeValue(element, attr as CFString, &value)
    return err == .success ? value : nil
}

func getStringAttr(_ element: AXUIElement, _ attr: String) -> String? {
    guard let val = getAttribute(element, attr) else { return nil }
    return val as? String
}

func getPosition(_ element: AXUIElement) -> (Double, Double)? {
    var value: AnyObject?
    let err = AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &value)
    guard err == .success, let val = value else { return nil }
    var point = CGPoint.zero
    AXValueGetValue(val as! AXValue, .cgPoint, &point)
    return (Double(point.x), Double(point.y))
}

func getSize(_ element: AXUIElement) -> (Double, Double)? {
    var value: AnyObject?
    let err = AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &value)
    guard err == .success, let val = value else { return nil }
    var size = CGSize.zero
    AXValueGetValue(val as! AXValue, .cgSize, &size)
    return (Double(size.width), Double(size.height))
}

func getChildren(_ element: AXUIElement) -> [AXUIElement] {
    var value: AnyObject?
    let err = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value)
    guard err == .success, let children = value as? [AXUIElement] else { return [] }
    return children
}

func getWindows(_ app: AXUIElement) -> [AXUIElement] {
    var value: AnyObject?
    let err = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value)
    guard err == .success, let windows = value as? [AXUIElement] else { return [] }
    return windows
}

func performClick(_ element: AXUIElement) -> Bool {
    return AXUIElementPerformAction(element, kAXPressAction as CFString) == .success
}

// MARK: - JSON Output Helpers

func jsonString(_ dict: [String: Any]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
          let str = String(data: data, encoding: .utf8) else {
        return "{\"error\": \"JSON serialization failed\"}"
    }
    return str
}

func jsonArray(_ arr: [[String: Any]]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: arr, options: []),
          let str = String(data: data, encoding: .utf8) else {
        return "[]"
    }
    return str
}

// MARK: - Commands

func cmdFrontApp() {
    guard let app = getFocusedApp() else {
        print("{\"error\": \"No focused app\"}")
        return
    }
    let name = getStringAttr(app, kAXTitleAttribute) ?? "Unknown"
    let pid = getAttribute(app, "AXPid") as? Int ?? 0
    let windows = getWindows(app)

    var windowInfos: [[String: Any]] = []
    for w in windows.prefix(5) {
        let title = getStringAttr(w, kAXTitleAttribute) ?? ""
        let pos = getPosition(w) ?? (0, 0)
        let sz = getSize(w) ?? (0, 0)
        windowInfos.append([
            "title": title,
            "x": Int(pos.0), "y": Int(pos.1),
            "width": Int(sz.0), "height": Int(sz.1)
        ])
    }

    let result: [String: Any] = [
        "app": name,
        "pid": pid,
        "windowCount": windows.count,
        "windows": windowInfos
    ]
    print(jsonString(result))
}

func cmdClickable() {
    guard let app = getFocusedApp() else {
        print("{\"error\": \"No focused app\"}")
        return
    }
    let appName = getStringAttr(app, kAXTitleAttribute) ?? "Unknown"
    let windows = getWindows(app)

    let clickableRoles: Set<String> = [
        "AXButton", "AXLink", "AXMenuItem", "AXPopUpButton",
        "AXCheckBox", "AXRadioButton", "AXTab", "AXMenuButton",
        "AXDisclosureTriangle", "AXIncrementor", "AXToolbar"
    ]

    var elements: [[String: Any]] = []

    func findClickable(_ elem: AXUIElement, depth: Int) {
        guard depth <= 5, elements.count < 150 else { return }

        let role = getStringAttr(elem, kAXRoleAttribute) ?? ""

        if clickableRoles.contains(role) {
            let title = getStringAttr(elem, kAXTitleAttribute)
                ?? getStringAttr(elem, kAXDescriptionAttribute)
                ?? getStringAttr(elem, kAXHelpAttribute)
                ?? ""

            if let pos = getPosition(elem), let sz = getSize(elem) {
                // Skip zero-size or off-screen elements
                if sz.0 > 0 && sz.1 > 0 && pos.0 >= 0 && pos.1 >= 0 {
                    elements.append([
                        "role": String(role.dropFirst(2)), // Remove "AX" prefix
                        "title": title,
                        "x": Int(pos.0 + sz.0 / 2),
                        "y": Int(pos.1 + sz.1 / 2),
                        "width": Int(sz.0),
                        "height": Int(sz.1)
                    ])
                }
            }
        }

        let children = getChildren(elem)
        for child in children.prefix(60) {
            findClickable(child, depth: depth + 1)
        }
    }

    for w in windows.prefix(3) {
        findClickable(w, depth: 0)
    }

    let result: [String: Any] = [
        "app": appName,
        "clickable": elements
    ]
    print(jsonString(result))
}

func cmdTextFields() {
    guard let app = getFocusedApp() else {
        print("{\"error\": \"No focused app\"}")
        return
    }
    let appName = getStringAttr(app, kAXTitleAttribute) ?? "Unknown"
    let windows = getWindows(app)

    let textRoles: Set<String> = [
        "AXTextField", "AXTextArea", "AXStaticText", "AXComboBox", "AXSearchField"
    ]

    var fields: [[String: Any]] = []

    func findText(_ elem: AXUIElement, depth: Int) {
        guard depth <= 5, fields.count < 40 else { return }

        let role = getStringAttr(elem, kAXRoleAttribute) ?? ""

        if textRoles.contains(role) {
            let title = getStringAttr(elem, kAXTitleAttribute)
                ?? getStringAttr(elem, kAXDescriptionAttribute) ?? ""
            var value = getStringAttr(elem, kAXValueAttribute) ?? ""
            if value.count > 500 { value = String(value.prefix(500)) + "..." }

            // Check focused state
            let focused = (getAttribute(elem, kAXFocusedAttribute) as? Bool) ?? false

            var field: [String: Any] = [
                "role": String(role.dropFirst(2)),
                "title": title,
                "value": value,
                "focused": focused
            ]

            if let pos = getPosition(elem), let sz = getSize(elem) {
                field["x"] = Int(pos.0 + sz.0 / 2)
                field["y"] = Int(pos.1 + sz.1 / 2)
            }

            fields.append(field)
        }

        let children = getChildren(elem)
        for child in children.prefix(50) {
            findText(child, depth: depth + 1)
        }
    }

    for w in windows.prefix(3) {
        findText(w, depth: 0)
    }

    let result: [String: Any] = [
        "app": appName,
        "fields": fields
    ]
    print(jsonString(result))
}

func cmdTree(maxDepth: Int = 3) {
    guard let app = getFocusedApp() else {
        print("{\"error\": \"No focused app\"}")
        return
    }
    let appName = getStringAttr(app, kAXTitleAttribute) ?? "Unknown"
    let windows = getWindows(app)

    func buildTree(_ elem: AXUIElement, depth: Int) -> [String: Any]? {
        guard depth <= maxDepth else { return nil }

        let role = getStringAttr(elem, kAXRoleAttribute) ?? "unknown"
        let title = getStringAttr(elem, kAXTitleAttribute) ?? ""
        let desc = getStringAttr(elem, kAXDescriptionAttribute) ?? ""
        var value = getStringAttr(elem, kAXValueAttribute) ?? ""
        if value.count > 100 { value = String(value.prefix(100)) + "..." }

        var node: [String: Any] = ["role": role]
        if !title.isEmpty { node["title"] = title }
        if !desc.isEmpty { node["description"] = desc }
        if !value.isEmpty { node["value"] = value }

        if let pos = getPosition(elem) { node["position"] = [Int(pos.0), Int(pos.1)] }
        if let sz = getSize(elem) { node["size"] = [Int(sz.0), Int(sz.1)] }

        if depth < maxDepth {
            let children = getChildren(elem)
            if children.count > 0 && children.count < 60 {
                let childNodes = children.compactMap { buildTree($0, depth: depth + 1) }
                if !childNodes.isEmpty { node["children"] = childNodes }
            } else if children.count >= 60 {
                node["childCount"] = children.count
            }
        }

        return node
    }

    var windowTrees: [[String: Any]] = []
    for w in windows.prefix(3) {
        let title = getStringAttr(w, kAXTitleAttribute) ?? ""
        let pos = getPosition(w) ?? (0, 0)
        let sz = getSize(w) ?? (0, 0)

        var wInfo: [String: Any] = [
            "title": title,
            "position": [Int(pos.0), Int(pos.1)],
            "size": [Int(sz.0), Int(sz.1)]
        ]

        if let tree = buildTree(w, depth: 0) {
            wInfo["elements"] = tree
        }
        windowTrees.append(wInfo)
    }

    let result: [String: Any] = [
        "app": appName,
        "windowCount": windows.count,
        "windows": windowTrees
    ]
    print(jsonString(result))
}

func cmdClick(title: String, role: String?) {
    guard let app = getFocusedApp() else {
        print("{\"error\": \"No focused app\", \"clicked\": false}")
        return
    }
    let windows = getWindows(app)

    var found = false

    func findAndClick(_ elem: AXUIElement, depth: Int) {
        guard depth <= 6, !found else { return }

        let elemRole = getStringAttr(elem, kAXRoleAttribute) ?? ""
        let elemTitle = getStringAttr(elem, kAXTitleAttribute)
            ?? getStringAttr(elem, kAXDescriptionAttribute) ?? ""

        if elemTitle.localizedCaseInsensitiveContains(title) {
            if let filterRole = role {
                let cleanRole = elemRole.hasPrefix("AX") ? String(elemRole.dropFirst(2)) : elemRole
                guard cleanRole.localizedCaseInsensitiveCompare(filterRole) == .orderedSame else {
                    // Role doesn't match, continue searching
                    let children = getChildren(elem)
                    for child in children { findAndClick(child, depth: depth + 1) }
                    return
                }
            }

            found = performClick(elem)
            return
        }

        let children = getChildren(elem)
        for child in children {
            guard !found else { break }
            findAndClick(child, depth: depth + 1)
        }
    }

    for w in windows.prefix(3) {
        guard !found else { break }
        findAndClick(w, depth: 0)
    }

    let result: [String: Any] = [
        "clicked": found,
        "target": title
    ]
    print(jsonString(result))
}

func cmdFocused() {
    guard let app = getFocusedApp() else {
        print("{\"error\": \"No focused app\"}")
        return
    }

    var focusedElem: AnyObject?
    let err = AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &focusedElem)

    if err == .success, let elem = focusedElem {
        let axElem = elem as! AXUIElement
        let role = getStringAttr(axElem, kAXRoleAttribute) ?? "unknown"
        let title = getStringAttr(axElem, kAXTitleAttribute) ?? ""
        let value = getStringAttr(axElem, kAXValueAttribute) ?? ""

        var result: [String: Any] = [
            "role": role,
            "title": title,
            "value": String(value.prefix(200))
        ]

        if let pos = getPosition(axElem) { result["position"] = [Int(pos.0), Int(pos.1)] }
        if let sz = getSize(axElem) { result["size"] = [Int(sz.0), Int(sz.1)] }

        print(jsonString(result))
    } else {
        print("{\"error\": \"No focused UI element\"}")
    }
}

// MARK: - Check AX Permission

func checkAccessibility() -> Bool {
    let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue(): true] as CFDictionary
    return AXIsProcessTrustedWithOptions(opts)
}

// MARK: - Main

let args = CommandLine.arguments

guard args.count >= 2 else {
    let usage = """
    Usage: capy-ax <command> [args]
    Commands:
      clickable              List clickable elements with center coordinates
      tree [maxDepth]        Full AX element tree (default depth 3)
      text-fields            List text input fields
      click "title" [role]   Click element by title substring match
      focused                Info about currently focused element
      frontapp               Frontmost app info
      check                  Check if AX permission is granted
    """
    fputs(usage, stderr)
    exit(1)
}

let command = args[1].lowercased()

// Check permission first for all commands except 'check'
if command != "check" && !checkAccessibility() {
    print("{\"error\": \"Accessibility permission not granted. Add this binary to System Settings > Privacy & Security > Accessibility.\"}")
    exit(2)
}

switch command {
case "clickable":
    cmdClickable()
case "tree":
    let depth = args.count > 2 ? Int(args[2]) ?? 3 : 3
    cmdTree(maxDepth: depth)
case "text-fields", "textfields", "fields":
    cmdTextFields()
case "click":
    guard args.count >= 3 else {
        print("{\"error\": \"click requires title argument\"}")
        exit(1)
    }
    let role = args.count >= 4 ? args[3] : nil
    cmdClick(title: args[2], role: role)
case "focused":
    cmdFocused()
case "frontapp", "front":
    cmdFrontApp()
case "check":
    let trusted = checkAccessibility()
    print("{\"trusted\": \(trusted)}")
default:
    print("{\"error\": \"Unknown command: \(command)\"}")
    exit(1)
}
