import AppKit
import WebKit

struct WorkspaceScripts {
    let commands: String
    let continuity: String

    init(resources: URL) throws {
        commands = try String(contentsOf: resources.appendingPathComponent("Interface.js"), encoding: .utf8)
        continuity = try String(contentsOf: resources.appendingPathComponent("Continuity.js"), encoding: .utf8)
    }
}

enum Navigation: Equatable {
    case display, download, browser, block

    static func decide(host: LocalHost, url: URL, mainFrame: Bool?, fromWorkspace: Bool,
                       link: Bool, download: Bool) -> Navigation {
        if mainFrame == false {
            // The development preview has its own sandboxed frame. It never
            // receives the menu script or a way to open external applications.
            if url.absoluteString == "about:blank" { return .display }
            guard ["http", "https"].contains(url.scheme), ["localhost", "127.0.0.1", "::1"].contains(url.host),
                  url.user == nil, url.password == nil else { return .block }
            return .display
        }
        if mainFrame == true && host.owns(url) {
            if download && fromWorkspace && url.path.hasPrefix("/api/blobs/") { return .download }
            return url.path == "/" && url.query == nil ? .display : .block
        }
        guard fromWorkspace, (link || mainFrame == nil), ["http", "https"].contains(url.scheme),
              url.host != nil, url.user == nil, url.password == nil else { return .block }
        return .browser
    }
}

final class WorkspaceWeb: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKDownloadDelegate {
    let view: WKWebView
    let host: LocalHost
    weak var owner: WorkspaceWindow?
    private var saves = [ObjectIdentifier: (file: URL, target: URL)]()
    private var observations = [NSKeyValueObservation]()
    private var acceptingLoad = false

    init(host: LocalHost, id: UUID, script: WorkspaceScripts, storage: WKWebsiteDataStore) {
        self.host = host
        let config = WKWebViewConfiguration()
        config.websiteDataStore = storage
        config.applicationNameForUserAgent = "WispDesktop"
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        let controller = config.userContentController
        let restore = "(() => {const windowID = '\(id.uuidString)';\n" + script.continuity + "\n})();"
        controller.addUserScript(WKUserScript(source: restore, injectionTime: .atDocumentStart,
                                              forMainFrameOnly: true, in: .defaultClient))
        controller.addUserScript(WKUserScript(source: script.commands, injectionTime: .atDocumentEnd,
                                              forMainFrameOnly: true, in: .defaultClient))
        view = WKWebView(frame: .zero, configuration: config)
        super.init()
        controller.add(self, contentWorld: .defaultClient, name: "appearance")
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsBackForwardNavigationGestures = true
        view.setAccessibilityLabel("Wisp workspace")
        view.underPageBackgroundColor = .windowBackgroundColor
        observations = [
            view.observe(\.title) { [weak self] _, _ in self?.owner?.updateTitle() },
            view.observe(\.url) { [weak self] _, _ in self?.owner?.updateTitle() },
            view.observe(\.canGoBack) { [weak self] _, _ in self?.owner?.updateHistory() },
            view.observe(\.canGoForward) { [weak self] _, _ in self?.owner?.updateHistory() }
        ]
    }

    func load(_ url: URL) {
        acceptingLoad = true
        view.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    @MainActor func saveWindow() async -> Bool {
        guard host.owns(view.url) else { return true }
        return await withCheckedContinuation { continuation in
            var pending = true
            func finish(_ saved: Bool) {
                if pending {
                    pending = false
                    continuation.resume(returning: saved)
                }
            }
            view.callAsyncJavaScript("return window.saveWispWindow?.() ?? true", arguments: [:],
                                     in: nil, in: .defaultClient) { result in
                finish((try? result.get()) as? Bool == true)
            }
            // A hung content process must never hang Quit.
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { finish(false) }
        }
    }

    func detach() {
        observations.removeAll()
        view.configuration.userContentController.removeScriptMessageHandler(forName: "appearance", contentWorld: .defaultClient)
        view.stopLoading()
        view.navigationDelegate = nil
        view.uiDelegate = nil
    }

    func whenReady(_ name: String) {
        guard host.owns(view.url) else { return }
        // React can paint the shell before installing keyboard handlers. Only
        // retry an unhandled shortcut, and never queue one past a dialog.
        view.callAsyncJavaScript("""
            for (let attempt = 0; attempt < 80; attempt++) {
              if (document.querySelector('#wisp-auth-token, dialog[open]')) return;
              if (document.querySelector('.task-nav, .desktop-chat, .phone-task') &&
                  window.wispCommand?.(action)) return;
              await new Promise(done => setTimeout(done, 80));
            }
            """, arguments: ["action": name], in: nil, in: .defaultClient, completionHandler: nil)
    }

    // AppKit actions can create history entries without a web gesture.
    // Use the adjacent entry so Back from Inbox doesn't skip the task.
    func stepHistory(by offset: Int) {
        guard let item = view.backForwardList.item(at: offset), host.owns(item.url),
              item.url.path == "/", item.url.query == nil else { return }
        view.go(to: item)
    }

    func command(_ name: String) {
        guard host.owns(view.url) else { return }
        view.window?.makeFirstResponder(view)
        // The shell can already be visible while the new window is still
        // loading its first host inventory. Wait for a handled shortcut.
        if ["new", "manager", "home", "attention", "machines"].contains(name) {
            whenReady(name)
            return
        }
        view.callAsyncJavaScript("window.wispCommand?.(action)", arguments: ["action": name],
                                 in: nil, in: .defaultClient, completionHandler: nil)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, host.owns(message.frameInfo.request.url),
              let state = message.body as? [String: Any], let dark = state["dark"] as? Bool,
              let count = state["count"] as? Int, count >= 0 else { return }
        owner?.updateAppearance(dark: dark, count: count)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        // Programmatic loads have no source document. Never dereference
        // the source request for an empty WKFrameInfo.
        let main = action.sourceFrame.isMainFrame && host.owns(action.sourceFrame.request.url)
        if !main && action.targetFrame?.isMainFrame == true && !acceptingLoad {
            decisionHandler(.cancel)
            return
        }
        if action.targetFrame?.isMainFrame == true { acceptingLoad = false }
        switch Navigation.decide(host: host, url: url, mainFrame: action.targetFrame?.isMainFrame,
                                 fromWorkspace: main, link: action.navigationType == .linkActivated,
                                 download: action.shouldPerformDownload) {
        case .display: decisionHandler(.allow)
        case .download: decisionHandler(.download)
        case .browser:
            decisionHandler(.cancel)
            NSWorkspace.shared.open(url)
        case .block: decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard host.owns(webView.url) else { return }
        owner?.didLoad()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled { owner?.loadFailed(error.localizedDescription) }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled { owner?.loadFailed(error.localizedDescription) }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        owner?.loadFailed("WebKit closed this window’s content. Your agents run separately. Reopen the workspace to check their progress.")
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard frame.isMainFrame, host.owns(frame.request.url), let window = view.window else { completionHandler(nil); return }
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.beginSheetModal(for: window) { response in completionHandler(response == .OK ? panel.urls : nil) }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard frame.isMainFrame, host.owns(frame.request.url), let window = view.window else { completionHandler(false); return }
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "Continue")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, decisionHandler: @escaping (WKDownload.RedirectPolicy) -> Void) {
        decisionHandler(host.owns(request.url) ? .allow : .cancel)
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        guard host.owns(response.url), let window = view.window else { completionHandler(nil); return }
        let save = NSSavePanel()
        save.nameFieldStringValue = (suggestedFilename as NSString).lastPathComponent
        save.beginSheetModal(for: window) { [self] result in
            guard result == .OK, let url = save.url else { completionHandler(nil); return }
            do {
                // WKDownload needs a new path. Keep the previous copy intact
                // until the replacement has arrived in full.
                let dir = try FileManager.default.url(for: .itemReplacementDirectory, in: .userDomainMask,
                                                      appropriateFor: url, create: true)
                let file = dir.appendingPathComponent("artifact")
                saves[ObjectIdentifier(download)] = (file, url)
                completionHandler(file)
            } catch {
                completionHandler(nil)
                showError(error)
            }
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let (file, target) = saves.removeValue(forKey: ObjectIdentifier(download)) else { return }
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        do {
            if FileManager.default.fileExists(atPath: target.path) {
                _ = try FileManager.default.replaceItemAt(target, withItemAt: file)
            } else {
                try FileManager.default.moveItem(at: file, to: target)
            }
        } catch { showError(error) }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        guard let save = saves.removeValue(forKey: ObjectIdentifier(download)) else { return }
        try? FileManager.default.removeItem(at: save.file.deletingLastPathComponent())
        showError(error)
    }

    private func showError(_ error: Error) {
        if let window = view.window { NSAlert(error: error).beginSheetModal(for: window) }
    }
}
