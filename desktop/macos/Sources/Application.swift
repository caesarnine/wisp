import AppKit
import WebKit

@MainActor final class WispApplication: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    private let home: URL
    private let binary: URL
    private let script: WorkspaceScripts
    private let storage: WKWebsiteDataStore
    let preferences: UserDefaults
    private(set) var windows = [WorkspaceWindow]()
    private var connections = [LocalHost: HostConnection]()

    // Only opaque UUIDs and sanitized local routes are stored outside WebKit.
    private struct SavedWindow: Codable {
        let id: UUID
        let route: URL
    }

    private func recent(_ host: LocalHost) -> [SavedWindow] {
        guard let data = preferences.data(forKey: "Recent.\(host.port)") else { return [] }
        return (try? JSONDecoder().decode([SavedWindow].self, from: data)) ?? []
    }

    private func noteClosed(_ window: WorkspaceWindow) {
        guard window.ready else { return }
        let local = window.connection.host
        var saved = recent(local).filter { $0.id != window.id }
        saved.insert(SavedWindow(id: window.id, route: window.destination), at: 0)
        preferences.set(try? JSONEncoder().encode(Array(saved.prefix(10))), forKey: "Recent.\(local.port)")
    }

    init(home: URL, binary: URL, script: WorkspaceScripts, storage: WKWebsiteDataStore? = nil,
         preferences: UserDefaults = .standard) {
        self.home = home
        self.binary = binary
        self.script = script
        self.storage = storage ?? .default()
        self.preferences = preferences
    }

    var host: LocalHost {
        LocalHost.configured(home: home, portOverride: UInt16(exactly: preferences.integer(forKey: "HostPort")))
    }

    var zoom: CGFloat {
        let value = preferences.double(forKey: "Zoom")
        return (0.75...1.5).contains(value) ? value : 1
    }

    var active: WorkspaceWindow? {
        let key = NSApp.keyWindow ?? NSApp.mainWindow
        return windows.first { $0.window === key }
            ?? NSApp.orderedWindows.compactMap { candidate in windows.first { $0.window === candidate } }.first
            ?? windows.last
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenus()
        openWindow(restore: true)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if !hasVisibleWindows { reveal() }
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !windows.isEmpty else { return .terminateNow }
        Task {
            for window in windows {
                guard await window.prepareToClose() else {
                    sender.reply(toApplicationShouldTerminate: false)
                    return
                }
            }
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        for window in windows { noteClosed(window) }
        if let window = active {
            noteClosed(window)
            remember(window)
            window.window?.saveFrame(usingName: "Workspace")
        }
    }

    func remember(_ window: WorkspaceWindow) {
        guard window.ready else { return }
        preferences.set(window.destination.absoluteString, forKey: "Workspace.\(window.connection.host.port)")
    }

    func closed(_ window: WorkspaceWindow) {
        noteClosed(window)
        windows.removeAll { $0 === window }
        updateBadge()
    }

    func updateBadge() {
        let count = active.flatMap { $0.ready ? $0.attention : nil } ?? 0
        NSApp.dockTile.badgeLabel = count == 0 ? nil : String(count)
    }

    func openWindow(restore: Bool = false, command: String? = nil, on target: HostConnection? = nil) {
        let local = target?.host ?? host
        let connection = target ?? connections[local] ?? HostConnection(host: local, home: home, binary: binary)
        connections[local] = connection
        let saved = preferences.string(forKey: "Workspace.\(local.port)").flatMap(URL.init(string:))
        let previous = restore ? recent(local).first(where: { entry in
            !windows.contains(where: { $0.id == entry.id })
        }) : nil
        let url = restore ? local.taskURL(previous?.route ?? saved) ?? local.url : local.url
        let window = WorkspaceWindow(app: self, id: previous?.id ?? UUID(), connection: connection, destination: url,
                                     script: script, storage: storage, command: command)
        windows.append(window)
        window.showWindow(self)
        window.window?.makeKeyAndOrderFront(nil)
        window.load()
    }

    func reveal() {
        if let window = active?.window {
            if window.isMiniaturized { window.deminiaturize(nil) }
            window.makeKeyAndOrderFront(nil)
        } else { openWindow(restore: true) }
    }

    @objc func settings() {
        let dialog = NSAlert()
        dialog.messageText = "Local Connection"
        dialog.informativeText = "Leave the port blank to use your Wisp service or start the bundled host on port 7420. Enter a port to connect only to a host you start yourself.\n\nQuitting the app leaves agents running on the host. Add remote computers in Machines."
        let port = NSTextField(string: preferences.string(forKey: "HostPort") ?? "")
        port.frame.size = NSSize(width: 305, height: 26)
        port.placeholderString = "Automatic"
        port.setAccessibilityLabel("Local Wisp port")
        dialog.accessoryView = port
        dialog.addButton(withTitle: "Connect")
        dialog.addButton(withTitle: "Cancel")
        dialog.window.initialFirstResponder = port
        while dialog.runModal() == .alertFirstButtonReturn {
            let value = port.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            if value.isEmpty { preferences.removeObject(forKey: "HostPort") }
            else if let number = UInt16(value), number > 0 { preferences.set(Int(number), forKey: "HostPort") }
            else {
                dialog.informativeText = "Enter a port from 1 through 65535, or leave the field blank for automatic setup."
                port.selectText(nil)
                continue
            }
            if let current = active, current.connection.host == host {
                if !current.ready { current.load() }
            } else {
                let failed = active.flatMap { $0.ready ? nil : $0 }
                openWindow(restore: true)
                failed?.close()
            }
            break
        }
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        guard let name = item.representedObject as? String else { return true }
        switch name {
        case "window", "guide", "releases", "show": return true
        case "new", "manager", "home", "messages", "attention": return active?.ready ?? true
        case "restore":
            return recent(active?.connection.host ?? host).contains { entry in
                !windows.contains(where: { $0.id == entry.id })
            }
        case "reload": return active != nil
        case "back": return active?.web.view.canGoBack == true
        case "forward": return active?.web.view.canGoForward == true
        case "copy": return active?.connection.host.taskURL(active?.destination) != nil
        case "zoomIn": return zoom < 1.5
        case "zoomOut": return zoom > 0.75
        default: return active?.ready == true
        }
    }

    @objc func performCommand(_ sender: NSMenuItem) {
        guard let name = sender.representedObject as? String else { return }
        switch name {
        case "window": openWindow(on: active?.connection)
        case "restore": openWindow(restore: true, on: active?.connection)
        case "show": reveal()
        case "guide": NSWorkspace.shared.open(URL(string: "https://github.com/caesarnine/wisp/blob/main/docs/guide.md")!)
        case "releases": NSWorkspace.shared.open(URL(string: "https://github.com/caesarnine/wisp/releases/latest")!)
        case "back": active?.web.stepHistory(by: -1)
        case "forward": active?.web.stepHistory(by: 1)
        case "reload": active?.load()
        case "browser": if let url = active?.destination { NSWorkspace.shared.open(url) }
        case "copy":
            if let url = active?.connection.host.taskURL(active?.destination) {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(url.absoluteString, forType: .string)
            }
        case "zoomIn", "zoomOut", "zoomReset":
            let value = name == "zoomReset" ? 1 : min(1.5, max(0.75, zoom + (name == "zoomIn" ? 0.125 : -0.125)))
            preferences.set(value, forKey: "Zoom")
            for window in windows { window.web.view.pageZoom = value }
        default:
            if !NSApp.isActive { NSApp.activate(ignoringOtherApps: true) }
            guard active != nil else {
                openWindow(restore: !["new", "home", "manager", "attention"].contains(name), command: name)
                return
            }
            reveal()
            active?.web.command(name)
        }
    }

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        let menu = NSMenu()
        for (title, name) in [("Home", "home"), ("Inbox", "attention"), ("New Manager…", "manager"), ("New Task", "new"), ("Search Conversations…", "messages")] {
            addCommand(menu, title, name)
        }
        return menu
    }

    private func addCommand(_ menu: NSMenu, _ title: String, _ name: String, _ key: String = "",
                            _ modifiers: NSEvent.ModifierFlags = .command) {
        // AppKit compares the shifted character, e.g. "F" for ⇧⌘F.
        let equivalent = modifiers.contains(.shift) ? key.uppercased() : key
        let item = menu.addItem(withTitle: title, action: #selector(performCommand(_:)), keyEquivalent: equivalent)
        item.target = self
        item.representedObject = name
        item.keyEquivalentModifierMask = modifiers
    }

    func buildMenus() {
        let bar = NSMenu()
        NSApp.mainMenu = bar
        func section(_ name: String) -> NSMenu {
            let item = NSMenuItem()
            bar.addItem(item)
            let child = NSMenu(title: name)
            item.submenu = child
            return child
        }
        let app = section("Wisp")
        app.addItem(withTitle: "About Wisp", action: #selector(NSApp.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        addCommand(app, "View Latest Release…", "releases")
        app.addItem(.separator())
        app.addItem(withTitle: "Local Connection…", action: #selector(settings), keyEquivalent: ",").target = self
        addCommand(app, "Machines…", "machines", "m", [.command, .shift])
        addCommand(app, "Pair Phone…", "pair")
        app.addItem(.separator())
        app.addItem(withTitle: "Hide Wisp", action: #selector(NSApp.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: "Hide Others", action: #selector(NSApp.hideOtherApplications(_:)), keyEquivalent: "h")
            .keyEquivalentModifierMask = [.command, .option]
        app.addItem(withTitle: "Show All", action: #selector(NSApp.unhideAllApplications(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "Quit Wisp", action: #selector(NSApp.terminate(_:)), keyEquivalent: "q")
        let file = section("File")
        addCommand(file, "New Task", "new", "n")
        addCommand(file, "New Manager…", "manager", "n", [.command, .option])
        addCommand(file, "New Window", "window", "n", [.command, .shift])
        addCommand(file, "Reopen Closed Window", "restore", "t", [.command, .shift])
        file.addItem(.separator())
        addCommand(file, "Copy Local Link", "copy", "c", [.command, .shift])
        addCommand(file, "Open in Browser", "browser", "b", [.command, .shift])
        file.addItem(.separator())
        file.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        let edit = section("Edit")
        for (title, selector, key) in [("Undo","undo:","z"), ("Redo","redo:","Z"), ("","",""),
                                        ("Cut","cut:","x"), ("Copy","copy:","c"), ("Paste","paste:","v"),
                                        ("Select All","selectAll:","a")] {
            if title.isEmpty { edit.addItem(.separator()); continue }
            edit.addItem(withTitle: title, action: NSSelectorFromString(selector), keyEquivalent: key)
        }
        edit.addItem(.separator())
        addCommand(edit, "Find in Conversation…", "find", "f")
        addCommand(edit, "Search Conversations…", "messages", "f", [.command, .shift])
        let view = section("View")
        addCommand(view, "Command Palette…", "palette", "k")
        addCommand(view, "Home", "home", "h", [.command, .shift])
        addCommand(view, "Inbox", "attention", "1")
        addCommand(view, "Open File…", "files", "p")
        addCommand(view, "Toggle Changes", "changes", "d", [.command, .shift])
        addCommand(view, "Toggle Sidebar", "sidebar", "\\")
        addCommand(view, "Switch Theme", "theme")
        view.addItem(.separator())
        addCommand(view, "Actual Size", "zoomReset", "0")
        addCommand(view, "Zoom In", "zoomIn", "=")
        addCommand(view, "Zoom Out", "zoomOut", "-")
        view.addItem(.separator())
        addCommand(view, "Reload Workspace", "reload", "r")
        view.addItem(withTitle: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
            .keyEquivalentModifierMask = [.control, .command]
        let window = section("Window")
        NSApp.windowsMenu = window
        window.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        window.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        window.addItem(.separator())
        addCommand(window, "Show Workspace", "show")
        addCommand(window, "Back", "back", "[")
        addCommand(window, "Forward", "forward", "]")
        let help = section("Help")
        NSApp.helpMenu = help
        addCommand(help, "Keyboard Shortcuts", "shortcuts")
        addCommand(help, "Wisp Guide", "guide")
    }
}
