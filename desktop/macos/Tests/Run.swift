import AppKit
import WebKit

private func check(_ condition: Bool, _ message: String) throws {
    if !condition { throw ConnectionIssue(message) }
}

private func ephemeralPort() throws -> UInt16 {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { throw ConnectionIssue("socket") }
    defer { close(fd) }
    var address = sockaddr_in()
    address.sin_family = sa_family_t(AF_INET)
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    var count = socklen_t(MemoryLayout<sockaddr_in>.size)
    let code = withUnsafeMutablePointer(to: &address) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { addr -> Int32 in
            guard bind(fd, addr, count) == 0 else { return -1 }
            return getsockname(fd, addr, &count)
        }
    }
    try check(code == 0, "Could not allocate a test port")
    return UInt16(bigEndian: address.sin_port)
}

private typealias JSON = [String: Any]

@MainActor private final class Tests {
    let temp = URL(fileURLWithPath: CommandLine.arguments[1])
    let home: URL
    let host: LocalHost
    let connection: HostConnection
    let app: WispApplication
    let script: WorkspaceScripts
    var window: WorkspaceWindow { app.windows.last! }

    init(galleryPort: UInt16? = nil) throws {
        home = temp.appendingPathComponent(galleryPort == nil ? "home" : "laptop")
        script = try WorkspaceScripts(resources: URL(fileURLWithPath: CommandLine.arguments[2]))
        host = LocalHost(port: try galleryPort ?? ephemeralPort(), mayStart: galleryPort == nil)
        let launcher = temp.appendingPathComponent("start")
        connection = HostConnection(host: host, home: home, binary: launcher)
        let prefs = UserDefaults(suiteName: "WispTests-" + UUID().uuidString)!
        app = WispApplication(home: home, binary: launcher, script: script, storage: .nonPersistent(), preferences: prefs)
    }

    func stop() {
        for controller in app.windows { controller.close() }
        if let process = connection.process, process.isRunning {
            process.terminate()
            process.waitUntilExit()
        }
    }

    func request(_ path: String, _ body: JSON? = nil) async throws -> JSON {
        var request = URLRequest(url: host.url.appendingPathComponent("api/" + path))
        if let body {
            request.httpMethod = "POST"
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        try check((200..<300).contains((response as? HTTPURLResponse)?.statusCode ?? 0), "Request failed \(path)")
        return (try? JSONSerialization.jsonObject(with: data) as? JSON) ?? [:]
    }

    func policy() throws {
        let local = host.url.absoluteString
        try check(host.taskURL(URL(string: local + "#task=t&agent=s&tool=diff")) != nil, "Valid link")
        for route in ["#new", "#inbox", "#assignment=asn_123", "#approval=req1&task=t&agent=s&tool=task"] {
            try check(host.taskURL(URL(string: local + route))?.absoluteString == local + route, "Restore \(route)")
        }
        for bad in [local + "#assignment=asn_123&action=accept", local + "#inbox&join=secret", local + "#join=private", local + "#task=a&op=run", local + "#task=../work",
                    local + "api/blobs/name#task=a", "https://example.com/#task=a"] {
            try check(host.taskURL(URL(string: bad)) == nil, "Rejected unsafe link")
        }
        let cleaned = host.taskURL(URL(string: local + "?private=test#task=example"))
        try check(cleaned?.absoluteString == local + "#task=example", "Did not remove query")
        func policy(_ url: String, frame: Bool? = true, trusted: Bool = true,
                    click: Bool = true, download: Bool = false) -> Navigation {
            Navigation.decide(host: host, url: URL(string: url)!, mainFrame: frame,
                              fromWorkspace: trusted, link: click, download: download)
        }
        try check(policy(local) == .display, "Wisp origin")
        try check(policy("http://127.0.0.1:8080/page", frame: false) == .display, "Preview")
        try check(policy(local + "api/blobs/abc", download: true) == .download, "Artifact")
        try check(policy("https://example.com/pr/1", frame: nil) == .browser, "PR link")
        try check(policy("https://example.com", click: false) == .block, "External redirect")
        try check(policy("https://example.com", frame: nil, trusted: false) == .block, "Preview popup")
        for url in ["file:///tmp/notes", "javascript:alert(1)", "wisp://run", "https://user:p@example.com/"] {
            try check(policy(url) == .block, "Non-web URL")
        }
        try check(LocalHost.Probe.classify(Data("{}".utf8), status: 200) == .occupied, "Unknown local server")
        let locked = Data(#"{"error":"remote authentication required — sign in"}"#.utf8)
        try check(LocalHost.Probe.classify(locked, status: 401) == .locked, "Locked host")
        let automatic = LocalHost.configured(home: home, portOverride: nil)
        try check(automatic.port == 7420 && automatic.mayStart, "Automatic port")
        let service = home.appendingPathComponent("Library/LaunchAgents/dev.wisp.daemon.plist")
        try FileManager.default.createDirectory(at: service.deletingLastPathComponent(), withIntermediateDirectories: true)
        let data = try PropertyListSerialization.data(fromPropertyList: [
            "ProgramArguments": ["wisp","daemon","--bind","127.0.0.1:7800","--local-only"]
        ], format: .xml, options: 0)
        try data.write(to: service)
        let managed = LocalHost.configured(home: home, portOverride: nil)
        try check(managed.port == 7800 && !managed.mayStart, "Service detection")
        let override = LocalHost.configured(home: home, portOverride: 7880)
        try check(override.port == 7880 && !override.mayStart, "Attach only")
        try FileManager.default.removeItem(at: service)
        let nvm = home.appendingPathComponent(".nvm")
        for dir in ["alias", "versions/node/v22.8.0/bin", "versions/node/v22.13.0/bin", "versions/node/v24.0.0/bin"] {
            try FileManager.default.createDirectory(at: nvm.appendingPathComponent(dir), withIntermediateDirectories: true)
        }
        try "22\n".write(to: nvm.appendingPathComponent("alias/default"), atomically: true, encoding: .utf8)
        let path = toolPath(home: home, environment: [:])
        try check(path.contains("v22.13.0/bin") && !path.contains("v24.0.0/bin"), "Finder NVM default")
        print("PASS  Navigation, links, authentication, host selection and Finder PATH")
    }

    @discardableResult func js(_ code: String) async throws -> Any? {
        // The Swift 5.8 async overlay force-unwraps JavaScript undefined.
        try await withCheckedThrowingContinuation { resume in
            window.web.view.evaluateJavaScript(code) { value, error in
                if let error { resume.resume(throwing: error) }
                else { resume.resume(returning: value) }
            }
        }
    }

    func wait(_ expression: String) async throws {
        for _ in 0..<130 {
            if window.ready, (try? await js("Boolean(" + expression + ")") as? Bool) == true { return }
            try await Task.sleep(nanoseconds: 80_000_000)
        }
        let state = try? await js("JSON.stringify([location.hash, document.querySelector('[data-objective]')?.value.length, document.body.innerText.slice(-280)])")
        throw ConnectionIssue("Timed out checking \(expression). Ready \(window.ready). \(state ?? "")")
    }

    func command(_ name: String) throws {
        let all = NSApp.mainMenu!.items.flatMap { $0.submenu?.items ?? [] }
        guard let item = all.first(where: { ($0.representedObject as? String) == name }),
              app.validateMenuItem(item) else { throw ConnectionIssue("Unavailable menu item \(name)") }
        app.performCommand(item)
    }

    func capture(_ name: String) async throws {
        guard let folder = ProcessInfo.processInfo.environment["WISP_SHOTS"], !folder.isEmpty else { return }
        let dir = URL(fileURLWithPath: folder)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try await Task.sleep(nanoseconds: 300_000_000)
        // A covered window can leave CSS transitions at their first frame.
        try await js("document.getAnimations().forEach(a=>{if (a.playState==='running' && a.effect.getTiming().iterations===1) a.finish()})")
        // Render only this fixture's own native frame and embedded page.
        guard let view = window.window?.contentView?.superview,
              let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) else {
            throw ConnectionIssue("Couldn't draw the test window")
        }
        view.cacheDisplay(in: view.bounds, to: bitmap)
        try bitmap.representation(using: .png, properties: [:])!.write(to: dir.appendingPathComponent(name + ".png"))
    }

    // Optional gallery run against the two-host web/tests/collaboration.cjs
    // fixture. Never start, modify or capture a user's running host.
    func gallery() async throws {
        let info = try await request("info")
        try check(!host.mayStart && temp.lastPathComponent.hasPrefix("wisp-collaboration-") &&
                  info["home_dir"] as? String == home.path && info["node_name"] as? String == "laptop",
                  "Refusing to capture a non-fixture host")
        app.buildMenus()
        app.openWindow(on: connection)
        window.window?.setFrame(NSRect(x: 0, y: 0, width: 1440, height: 912), display: true)
        try await wait("document.querySelector('[aria-label=\"Expand Fix early renewal dates\"]')")
        try await js("document.querySelector('[aria-label=\"Expand Fix early renewal dates\"]').click()")
        try await js("document.querySelector('.task-link').click()")
        try await wait("document.body.innerText.includes('ready for review')")
        try command("changes")
        try await wait("document.querySelector('[aria-label=\"Review renewal.cjs\"]')")
        try await js("document.querySelector('[aria-label=\"Review renewal.cjs\"]').click()")
        try await wait("document.querySelector('[aria-label=\"File diff\"]')?.innerText.includes('timeZone')")
        for theme in ["light", "dark"] {
            if try await js("document.documentElement.dataset.theme") as? String != theme {
                try command("theme")
            }
            try await wait("document.documentElement.dataset.theme === '\(theme)'")
            try await capture("mac-\(theme)")
        }
    }

    func run() async throws {
        try policy()
        let start = Date()
        async let first: Void = connection.connect()
        async let second: Void = connection.connect()
        _ = try await (first, second)
        let info = try await request("info")
        try check(info["home_dir"] as? String == home.path && info["node_name"] as? String == "studio",
                  "Refusing to test against a non-fixture host")
        try check(-start.timeIntervalSinceNow > 2 && ["claude", "codex"].allSatisfy {
            FileManager.default.fileExists(atPath: home.appendingPathComponent(".\($0)-checked").path)
        }, "The delayed CLI fixture was not exercised")
        let node = info["node_id"] as! String
        try check(HostConnection.inUse(home.appendingPathComponent(".wisp/wisp.db")), "Database guard")
        let other = HostConnection(host: LocalHost(port: try ephemeralPort(), mayStart: true),
                                   home: home, binary: connection.binary)
        do { try await other.connect(); throw ConnectionIssue("Second host started") }
        catch let error as ConnectionIssue { try check(error.message.contains("already open"), error.message) }
        print("PASS  Cold start, concurrent attach and database guard (\(Int(-start.timeIntervalSinceNow * 1000)) ms)")
        let firstPID = connection.process!.processIdentifier
        for title in ["Document webhooks", "Support annual plans", "Check invoice totals", "Improve mobile sign-in",
                      "Review the checkout", "Fix early renewal dates"] {
            var data: JSON = ["driver":"mock", "permission_mode":"ask", "workspace":["path":home.path], "title":title]
            if title == "Review the checkout" { data["initial_prompt"] = "wisp:ask" }
            if title == "Fix early renewal dates" { data["initial_prompt"] = "Check the renewal date in Pacific time." }
            let session = try await request("sessions", data)
            if title == "Fix early renewal dates" {
                _ = try await request("work", ["node_id":node, "action":["op":"save_task",
                    "session_id":session["session_id"]!, "task":["title":title,"pinned":true] as JSON]])
            }
        }
        app.buildMenus()
        let render = Date()
        app.openWindow(on: connection)
        try await wait("document.querySelector('.task-link') && document.querySelector('.page-head h1')?.innerText === 'Home'")
        print("PASS  Native WebKit loaded (\(Int(-render.timeIntervalSinceNow * 1000)) ms)")
        try await wait("document.querySelector('[aria-label=\"New task\"]')?.disabled === false")
        try await capture("start")
        try command("manager")
        try await wait("document.querySelector('dialog .manager-form')")
        try await capture("manager")
        try command("back")
        try await wait("!document.querySelector('dialog .manager-form')")
        try command("machines")
        try await wait("document.querySelector('dialog')?.innerText.includes('Machines')")
        try command("back")
        try await wait("!document.querySelector('dialog[open]')")
        print("PASS  Home, New Manager and Machines from native menus")
        try await js("document.querySelector('.task-link').click()")
        try await wait("document.querySelector('textarea[aria-label=\"Message agent\"]') && location.hash.startsWith('#task=')")
        try await capture("task")
        try check(host.taskURL(window.destination) != nil, "Window did not track active task")
        let link = window.destination
        guard let keyboard = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [.command, .shift],
                                               timestamp: 0, windowNumber: window.window!.windowNumber, context: nil,
                                               characters: "F", charactersIgnoringModifiers: "F", isARepeat: false, keyCode: 3),
              NSApp.mainMenu?.performKeyEquivalent(with: keyboard) == true else {
            throw ConnectionIssue("Conversation search key equivalent not registered")
        }
        try await wait("document.querySelector('[aria-label=\"Message text\"]')")
        try await js("""
        (()=>{const el=document.querySelector('[aria-label="Message text"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'Pacific time');
        el.dispatchEvent(new Event('input',{bubbles:true}));})()
        """)
        try await wait("document.querySelector('.message-hit')")
        try await capture("search")
        try command("back")
        try await wait("!document.querySelector('[aria-label=\"Message text\"]')")
        try command("palette")
        try await wait("document.querySelector('[aria-label=\"Search tasks and actions\"]')")
        try await js("document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))")
        try await wait("!document.querySelector('[aria-label=\"Search tasks and actions\"]')")
        try command("theme")
        try await Task.sleep(nanoseconds: 350_000_000)
        try await capture("theme")
        let dark = try await js("document.documentElement.dataset.theme === 'dark'") as? Bool
        try check(window.window?.appearance?.name == (dark == true ? .darkAqua : .aqua), "Theme mismatch")
        try command("zoomIn")
        try check(window.web.view.pageZoom > 1, "Zoom")
        try command("zoomReset")
        try check(window.web.view.pageZoom == 1, "Reset zoom")
        print("PASS  Task selection, conversation search, back, palette, theme and zoom")
        try await wait("Number(document.querySelector('[data-wisp-inbox-count]')?.dataset.wispInboxCount) > 0")
        let count = window.attention
        try check(count > 0 && NSApp.dockTile.badgeLabel == String(count), "Dock badge")
        try await js("""
        (()=>{const el = document.querySelector('[aria-label="Search tasks"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'Unmatched search');
        el.dispatchEvent(new Event('input',{bubbles:true}));})()
        """)
        try await wait("document.querySelector('[data-attention] .row-count')?.innerText.includes('0 of ')")
        try check(window.attention == count && NSApp.dockTile.badgeLabel == String(count), "Filtered badge")
        try command("sidebar")
        try await wait("!document.querySelector('.task-nav')")
        try check(window.attention == count, "Hiding the sidebar lost the global count")
        try command("attention")
        try await wait("location.hash === '#inbox' && document.querySelector('.action-row')")
        try await capture("inbox")
        try command("back")
        try await wait("location.hash.startsWith('#task=')")
        try check(window.destination == link, "Back from Inbox skipped the original task")
        try command("forward")
        try await wait("location.hash === '#inbox' && document.querySelector('.action-row')")
        try command("back")
        try await wait("location.hash.startsWith('#task=')")
        try check(window.destination == link, "Back after Forward lost the original task")
        try command("sidebar")
        try await wait("document.querySelector('.task-nav')")
        let old = window
        try command("window")
        try await wait("document.querySelector('.task-link')")
        try check(app.windows.count == 2 && old !== window && old.destination == link, "Independent windows")
        try check(connection.process?.processIdentifier == firstPID, "Duplicate host")
        window.close()
        app.remember(old)
        old.close()
        try check(app.windows.isEmpty && connection.process?.isRunning == true, "Closing windows stopped the host")
        app.openWindow(restore: true, on: connection)
        try await wait("document.querySelector('textarea[aria-label=\"Message agent\"]')")
        try check(window.destination == link, "Failed to reopen task")
        try command("new")
        try await wait("document.querySelector('[data-objective]')")
        print("PASS  Attention totals, independent windows, last task, host lifetime and new task")
        try await js("""
        (()=>{const el=document.querySelector('[data-objective]');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(el,'An unsent objective');
        el.dispatchEvent(new Event('input',{bubbles:true}));
        sessionStorage.setItem('not-a-draft','must stay private');
        })()
        """)
        try await wait("sessionStorage.getItem('wisp.new-prompt') === 'An unsent objective'")
        let draftWindow = window
        draftWindow.window?.performClose(nil)
        for _ in 0..<80 {
            if app.windows.isEmpty { break }
            try await Task.sleep(nanoseconds: 60_000_000)
        }
        try check(app.windows.isEmpty, "Closing a draft window")
        app.openWindow(on: connection)
        try await wait("document.querySelector('.home-page')")
        try command("new")
        try await wait("document.querySelector('[data-objective]')?.value === ''")
        try command("restore")
        try await wait("document.querySelector('[data-objective]')?.value === 'An unsent objective'")
        try check(try await js("sessionStorage.getItem('not-a-draft') === null") as? Bool == true, "Restored unrelated storage")
        print("PASS  Reopen unsent objective with separate windows and private tab data")
        try await interruptAndRecover(node: node)
        try await terminal(node: node)
        for open in app.windows { open.close() }
        app.openWindow(command: "messages", on: connection)
        // Simulate a cold start where the first shortcut reaches a visible
        // shell before the page has a key handler. Leave it unconsumed.
        let coldStart = WKUserScript(source: """
            window.addEventListener('keydown', event => {
              if (event.metaKey && event.shiftKey && event.key === 'f') {
                document.documentElement.dataset.missedShortcut = 'true';
                event.stopImmediatePropagation();
              }
            }, { capture: true, once: true });
            """, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .defaultClient)
        window.web.view.configuration.userContentController.addUserScript(coldStart)
        try await wait("document.querySelector('[aria-label=\"Message text\"]')")
        try check(try await js("document.documentElement.dataset.missedShortcut") as? String == "true",
                  "Cold Dock shortcut was not exercised")
        print("PASS  Conversation search opened directly from the Dock action")
        window.close()
        try await lockedHost()
    }

    func interruptAndRecover(node: String) async throws {
        // Both installed test CLIs failed their health checks. Make sure a
        // restored objective cannot go to the simulator without a choice.
        try await wait("document.querySelector('.new-controls') && document.querySelector('.start-task')?.disabled")
        try await js("document.querySelector('.agent-settings-toggle').click()")
        try await wait("document.querySelector('.agent-options option[value=mock]')")
        try await js("""
        (()=>{const agent=document.querySelector('.agent-options select');
        agent.value='mock';
        agent.dispatchEvent(new Event('change',{bubbles:true}));})()
        """)
        try await wait("document.querySelector('.new-controls')?.innerText.includes('Mock') && !document.querySelector('.start-task').disabled")
        try await js("document.querySelector('.start-task').click()")
        try await wait("document.querySelector('textarea[aria-label=\"Message agent\"]') && document.body.innerText.includes('Simulator')")
        let destination = window.destination
        let sid = try await js("new URLSearchParams(location.hash.slice(1)).get('agent')") as! String
        try check(!sid.isEmpty && host.taskURL(destination) != nil, "Missing task link")
        let (snapshot, _) = try await URLSession.shared.data(from: host.url.appendingPathComponent("api/sessions"))
        let sessions = try JSONSerialization.jsonObject(with: snapshot) as! [JSON]
        let session = sessions.first { $0["session_id"] as? String == sid }
        try check(session?["driver"] as? String == "mock", "Expected a simulator session")
        try await wait("document.querySelector('.task-head')")
        let pid = connection.process!.processIdentifier
        connection.process!.terminate()
        for _ in 0..<100 {
            if connection.process?.isRunning != true { break }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        try check(connection.process?.isRunning == false, "Interrupted test host did not stop")
        try command("reload")
        try await wait("document.querySelector('textarea[aria-label=\"Message agent\"]') && document.body.innerText.includes('Simulator')")
        let current = try await request("info")
        try check(current["node_id"] as? String == node && connection.process?.processIdentifier != pid,
                  "Failed to restart same host")
        try check(window.destination == destination, "Lost the selected session on reconnect")
        let endpoint = host.url.appendingPathComponent("api/sessions/\(sid)/events")
        let (bytes, _) = try await URLSession.shared.data(from: endpoint)
        let log = try JSONSerialization.jsonObject(with: bytes) as! [JSON]
        let sent = log.filter { ($0["kind"] as? JSON)?["type"] as? String == "prompt_accepted" }
        try check(sent.count == 1, "First prompt was lost or repeated")
        print("PASS  Submitted a prompt, restarted the host and recovered the task with a single delivery")
    }

    func terminal(node: String) async throws {
        try await js("Array.from(document.querySelectorAll('.task-head button')).find(b=>b.textContent.includes('Terminal') || b.getAttribute('aria-label')==='Terminal')?.click()")
        try await wait("document.querySelector('.shell-empty button')")
        try await js("document.querySelector('.shell-empty button').click()")
        try await wait("document.querySelector('[data-status=connected]')")
        let overview = try await request("work", ["node_id":node, "action":["op":"overview"]])
        guard let list = overview["terminals"] as? [JSON], list.count == 1, let id = list[0]["id"] as? String,
              list[0]["running"] as? Bool == true else { throw ConnectionIssue("Missing terminal") }
        try await capture("terminal")
        try command("reload")
        try await wait("document.querySelector('select[aria-label=Terminal]') && document.querySelector('.xterm')")
        let again = try await request("work", ["node_id":node, "action":["op":"overview"]])
        let terminals = again["terminals"] as? [JSON]
        try check(terminals?.count == 1 && terminals?.first?["id"] as? String == id
                  && terminals?.first?["running"] as? Bool == true, "Terminal was replaced")
        print("PASS  Real local shell survived a native reload")
    }

    func lockedHost() async throws {
        let address = LocalHost(port: try ephemeralPort(), mayStart: false)
        let lockedHome = temp.appendingPathComponent("locked")
        try FileManager.default.createDirectory(at: lockedHome, withIntermediateDirectories: true)
        let binary = URL(fileURLWithPath: ProcessInfo.processInfo.environment["TEST_HOST"]!)
        let server = Process()
        server.executableURL = binary
        server.arguments = ["daemon", "--require-auth", "--local-only", "--bind", "127.0.0.1:\(address.port)"]
        server.environment = ["HOME": lockedHome.path, "PATH": "/bin:/usr/bin", "WISP_AUTH_TOKEN": "wisp-test-only"]
        server.standardError = FileHandle.nullDevice
        server.standardOutput = FileHandle.nullDevice
        try server.run()
        defer {
            if server.isRunning { server.terminate(); server.waitUntilExit() }
        }
        for _ in 0..<80 {
            if await address.probe() == .locked { break }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        let remote = HostConnection(host: address, home: lockedHome, binary: binary)
        app.openWindow(on: remote)
        try await wait("document.getElementById('wisp-auth-token')")
        try check(remote.process == nil, "A protected host was replaced")
        try await capture("sign-in")
        try await js("""
        (()=>{const el=document.getElementById('wisp-auth-token');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'wisp-test-only');
        el.dispatchEvent(new Event('input',{bubbles:true}));})()
        """)
        try await wait("!document.getElementById('wisp-auth-token').form.querySelector('button').disabled")
        try await js("document.getElementById('wisp-auth-token').form.requestSubmit()")
        try await wait("!document.getElementById('wisp-auth-token') && document.querySelector('[aria-label=\"New task\"]:not(:disabled)')")
        try command("new")
        try await wait("document.querySelector('[data-objective]')")
        try command("home")
        try await wait("!location.hash && document.querySelector('.first-steps')")
        try check(await address.probe() == .locked, "Native probe inherited the browser's sign-in cookie")
        window.close()
        print("PASS  Protected host sign-in, no duplicate process or native credential sharing")
    }
}

@main struct TestRun {
    @MainActor static func main() {
        setbuf(stdout, nil)
        let application = NSApplication.shared
        application.setActivationPolicy(.accessory)
        Task { @MainActor in
            do {
                let port = ProcessInfo.processInfo.environment["WISP_GALLERY_PORT"].flatMap(UInt16.init)
                let tests = try Tests(galleryPort: port)
                defer { tests.stop() }
                if port != nil { try await tests.gallery() }
                else { try await tests.run() }
            } catch {
                fputs("FAIL  \(error.localizedDescription)\n", stderr)
                exit(1)
            }
            exit(0)
        }
        application.run()
    }
}
