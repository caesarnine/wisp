import AppKit
import WebKit

final class WorkspaceWindow: NSWindowController, NSWindowDelegate, NSToolbarDelegate {
    let id: UUID
    let connection: HostConnection
    let web: WorkspaceWeb
    weak var app: WispApplication?
    private let cover = NSStackView()
    private let headline = NSTextField(labelWithString: "Opening Wisp")
    private let detail = NSTextField(wrappingLabelWithString: "")
    private let progress = NSProgressIndicator()
    private let actions = NSStackView()
    private var loading: Task<Void, Never>?
    private var closing = false
    private var pendingCommand: String?
    private(set) var ready = false
    private(set) var attention = 0
    private(set) var destination: URL
    private let back = NSToolbarItem(itemIdentifier: .init("Back"))
    private let forward = NSToolbarItem(itemIdentifier: .init("Forward"))

    init(app: WispApplication, id: UUID, connection: HostConnection, destination: URL, script: WorkspaceScripts,
         storage: WKWebsiteDataStore, command: String?) {
        self.id = id
        self.app = app
        self.connection = connection
        self.destination = destination
        self.pendingCommand = command
        web = WorkspaceWeb(host: connection.host, id: id, script: script, storage: storage)
        let available = NSScreen.main?.visibleFrame.size ?? NSSize(width: 1340, height: 900)
        let frame = NSRect(x: 0, y: 0, width: min(1440, available.width * 0.90), height: min(950, available.height * 0.88))
        let window = NSWindow(contentRect: frame, styleMask: [.closable, .titled, .resizable, .miniaturizable],
                              backing: .buffered, defer: false)
        super.init(window: window)
        web.owner = self
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.title = "Wisp"
        window.titleVisibility = .hidden
        window.tabbingMode = .disallowed
        window.contentMinSize = NSSize(width: 790, height: 490)
        window.toolbarStyle = .unifiedCompact
        let toolbar = NSToolbar(identifier: "Workspace")
        toolbar.delegate = self
        toolbar.displayMode = .iconOnly
        toolbar.centeredItemIdentifier = .init("Search")
        window.toolbar = toolbar
        if !window.setFrameUsingName("Workspace") { window.center() }
        if let origin = app.active?.window?.frame {
            _ = window.cascadeTopLeft(from: NSPoint(x: origin.minX + 20, y: origin.maxY - 20))
        }
        let root = NSView()
        window.contentView = root
        web.view.translatesAutoresizingMaskIntoConstraints = false
        web.view.pageZoom = app.zoom
        root.addSubview(web.view)
        configureCover()
        root.addSubview(cover)
        NSLayoutConstraint.activate([
            web.view.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            web.view.trailingAnchor.constraint(equalTo: root.trailingAnchor),
            web.view.topAnchor.constraint(equalTo: root.topAnchor),
            web.view.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            cover.centerXAnchor.constraint(equalTo: root.centerXAnchor),
            cover.centerYAnchor.constraint(equalTo: root.centerYAnchor)
        ])
    }

    required init?(coder: NSCoder) { nil }

    private func configureCover() {
        cover.translatesAutoresizingMaskIntoConstraints = false
        cover.orientation = .vertical
        cover.spacing = 12
        let icon = NSImageView(image: NSApp.applicationIconImage)
        icon.imageScaling = .scaleProportionallyUpOrDown
        icon.widthAnchor.constraint(equalToConstant: 80).isActive = true
        icon.heightAnchor.constraint(equalTo: icon.widthAnchor).isActive = true
        cover.addArrangedSubview(icon)
        headline.font = .systemFont(ofSize: 20, weight: .semibold)
        cover.addArrangedSubview(headline)
        detail.maximumNumberOfLines = 0
        detail.widthAnchor.constraint(equalToConstant: 390).isActive = true
        detail.alignment = .center
        detail.textColor = .secondaryLabelColor
        detail.font = .systemFont(ofSize: 14)
        cover.addArrangedSubview(detail)
        progress.style = .spinning
        progress.controlSize = .small
        progress.isDisplayedWhenStopped = false
        cover.addArrangedSubview(progress)
        let settings = NSButton(title: "Local Connection…", target: app, action: #selector(WispApplication.settings))
        let retry = NSButton(title: "Retry", target: self, action: #selector(load))
        retry.keyEquivalent = "\r"
        actions.addArrangedSubview(settings)
        actions.addArrangedSubview(retry)
        cover.addArrangedSubview(actions)
    }

    @objc func load() {
        guard loading == nil else { return }
        ready = false
        cover.isHidden = false
        web.view.isHidden = true
        headline.stringValue = "Opening Wisp"
        detail.stringValue = "Connecting to your local host on port \(connection.host.port)…"
        actions.isHidden = true
        progress.startAnimation(nil)
        updateHistory()
        loading = Task { [weak self, connection] in
            do {
                try await connection.connect()
                guard let self, !Task.isCancelled else { return }
                self.web.load(self.destination)
            } catch {
                if !Task.isCancelled { self?.loadFailed(error.localizedDescription) }
            }
        }
    }

    func didLoad() {
        loading = nil
        ready = true
        app?.updateBadge()
        progress.stopAnimation(nil)
        cover.isHidden = true
        web.view.isHidden = false
        window?.makeFirstResponder(web.view)
        updateHistory()
        updateTitle()
        if let command = pendingCommand {
            pendingCommand = nil
            // Dock commands can arrive before React mounts after a cold start.
            web.whenReady(command)
        }
    }

    func loadFailed(_ error: String) {
        loading = nil
        ready = false
        web.view.isHidden = true
        progress.stopAnimation(nil)
        actions.isHidden = false
        app?.updateBadge()
        headline.stringValue = "Couldn’t open Wisp"
        detail.stringValue = error
        cover.isHidden = false
        updateHistory()
        NSAccessibility.post(element: headline, notification: .valueChanged)
    }

    func updateTitle() {
        guard ready, let window else { return }
        window.title = web.view.title ?? "Wisp"
        destination = connection.host.taskURL(web.view.url) ?? connection.host.url
        if window.isKeyWindow { app?.remember(self) }
    }

    func updateAppearance(dark: Bool, count: Int) {
        window?.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        attention = count
        app?.updateBadge()
    }

    func windowDidBecomeKey(_ notification: Notification) {
        if ready { app?.remember(self) }
        app?.updateBadge()
    }

    func prepareToClose() async -> Bool {
        if !ready { return true }
        if await web.saveWindow() { return true }
        let alert = NSAlert()
        alert.messageText = "Wisp couldn’t save this window’s drafts."
        alert.informativeText = "Closing it now could lose unsent changes. Your agents will keep running."
        alert.addButton(withTitle: "Keep Open")
        alert.addButton(withTitle: "Close Anyway")
        return alert.runModal() == .alertSecondButtonReturn
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard !closing else { return false }
        closing = true
        Task {
            if await prepareToClose() { sender.close() }
            closing = false
        }
        return false
    }

    func windowWillClose(_ notification: Notification) {
        window?.saveFrame(usingName: "Workspace")
        loading?.cancel()
        loading = nil
        web.detach()
        app?.closed(self)
    }

    func updateHistory() {
        back.isEnabled = ready && web.view.canGoBack
        forward.isEnabled = ready && web.view.canGoForward
        for item in window?.toolbar?.items ?? [] where ["Search", "Browser"].contains(item.itemIdentifier.rawValue) {
            item.isEnabled = ready
            (item.view as? NSButton)?.isEnabled = ready
        }
    }

    func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        [back.itemIdentifier, forward.itemIdentifier, .flexibleSpace, .init("Search"),
         .flexibleSpace, .init("Browser"), .init("Window")]
    }

    func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        toolbarDefaultItemIdentifiers(toolbar)
    }

    func toolbar(_ toolbar: NSToolbar, itemForItemIdentifier id: NSToolbarItem.Identifier,
                 willBeInsertedIntoToolbar flag: Bool) -> NSToolbarItem? {
        let item: NSToolbarItem
        let symbol: String
        let title: String
        switch id.rawValue {
        case "Back": (item, symbol, title) = (back, "chevron.left", "Back")
        case "Forward": (item, symbol, title) = (forward, "chevron.right", "Forward")
        case "Search":
            (item, symbol, title) = (NSToolbarItem(itemIdentifier: id), "magnifyingglass", "Search Conversations")
        case "Browser":
            (item, symbol, title) = (NSToolbarItem(itemIdentifier: id), "safari", "Open in Browser")
        case "Window":
            (item, symbol, title) = (NSToolbarItem(itemIdentifier: id), "plus.rectangle.on.rectangle", "New Window")
        default: return nil
        }
        item.label = title
        item.toolTip = title
        item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: title)
        item.target = self
        item.action = #selector(toolbarAction(_:))
        item.autovalidates = false
        if id.rawValue == "Search", let image = item.image {
            let button = NSButton(title: " Search conversations     ⇧⌘F", image: image, target: self,
                                  action: #selector(search))
            button.bezelStyle = .rounded
            button.imagePosition = .imageLeading
            button.setAccessibilityLabel(title)
            button.font = .systemFont(ofSize: 12, weight: .medium)
            button.widthAnchor.constraint(equalToConstant: 238).isActive = true
            item.view = button
        }
        return item
    }

    @objc private func search() { if ready { web.command("messages") } }

    @objc private func toolbarAction(_ item: NSToolbarItem) {
        switch item.itemIdentifier.rawValue {
        case "Back": web.stepHistory(by: -1)
        case "Forward": web.stepHistory(by: 1)
        case "Search": search()
        case "Browser": if ready { NSWorkspace.shared.open(destination) }
        case "Window": app?.openWindow()
        default: break
        }
    }
}
