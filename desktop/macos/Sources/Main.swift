import AppKit

@main struct Wisp {
    @MainActor static func main() {
        if CommandLine.arguments.dropFirst() == ["--version"] {
            print("Wisp " + (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "unknown"))
            return
        }
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        // A host started here would keep the disk image mounted after Quit.
        let location = Bundle.main.bundleURL
        if (location.path.hasPrefix("/Volumes/") || location.pathComponents.contains("AppTranslocation")),
           (try? location.resourceValues(forKeys: [.volumeIsReadOnlyKey]))?.volumeIsReadOnly == true {
            let alert = NSAlert()
            alert.messageText = "Copy Wisp to Applications"
            alert.informativeText = "Drag Wisp to Applications in Finder, then open it there. This lets you eject the disk image while your agents keep running."
            alert.addButton(withTitle: "Quit")
            alert.runModal()
            return
        }
        let binary = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/wisp")
        guard let resources = Bundle.main.resourceURL,
              let script = try? WorkspaceScripts(resources: resources) else {
            let alert = NSAlert()
            alert.messageText = "The Wisp app is incomplete."
            alert.informativeText = "Rebuild or reinstall Wisp.app. Your sessions are stored separately."
            alert.runModal()
            return
        }
        let delegate = WispApplication(home: FileManager.default.homeDirectoryForCurrentUser,
                                       binary: binary, script: script)
        app.delegate = delegate
        app.activate(ignoringOtherApps: true)
        withExtendedLifetime(delegate) { app.run() }
    }
}
