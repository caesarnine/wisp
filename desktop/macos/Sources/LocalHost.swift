import Foundation

/// The desktop client always talks to a loopback origin. Remote machines
/// remain subject to the local daemon's pairing and permission checks.
struct LocalHost: Hashable {
    static let defaultPort: UInt16 = 7420
    let port: UInt16
    let mayStart: Bool

    var url: URL { URL(string: "http://127.0.0.1:\(port)/")! }

    static func configured(home: URL, portOverride: UInt16?) -> LocalHost {
        if let port = portOverride, port != 0 { return LocalHost(port: port, mayStart: false) }
        let agent = home.appendingPathComponent("Library/LaunchAgents/dev.wisp.daemon.plist")
        if FileManager.default.fileExists(atPath: agent.path) {
            // Never replace a managed service with different bind, relay or auth flags.
            struct Service: Decodable { let ProgramArguments: [String] }
            let args = (try? PropertyListDecoder().decode(Service.self, from: Data(contentsOf: agent)))?.ProgramArguments ?? []
            let port = args.firstIndex(of: "--bind").flatMap { i -> UInt16? in
                guard i + 1 < args.count, let last = args[i + 1].split(separator: ":").last else { return nil }
                return UInt16(last)
            }
            return LocalHost(port: port ?? defaultPort, mayStart: false)
        }
        return LocalHost(port: defaultPort, mayStart: true)
    }

    func owns(_ candidate: URL?) -> Bool {
        guard let candidate else { return false }
        return candidate.scheme == "http" && candidate.host == "127.0.0.1"
            && candidate.port == Int(port) && candidate.user == nil && candidate.password == nil
    }

    /// No auth strings, launch context, arbitrary URLs or file paths ever go
    /// into window restoration, the clipboard or the external browser.
    func taskURL(_ candidate: URL?) -> URL? {
        guard owns(candidate), let candidate, candidate.path == "/",
              let fragment = candidate.fragment, fragment.utf8.count <= 512 else { return nil }
        let id = "[a-zA-Z0-9_-]{1,128}"
        let task = "(task=\(id)(&agent=\(id))?|agent=\(id))(&tool=(task|files|diff|terminal|preview))?"
        let item = "(assignment|approval|decision)=\(id)(&\(task))?"
        let allowed = "^(new|inbox|managers|more|\(task)|\(item))$"
        guard fragment.range(of: allowed, options: .regularExpression) != nil else { return nil }
        return URL(string: url.absoluteString + "#" + fragment)
    }

    enum Probe: Equatable {
        case available, locked, missing, occupied, unresponsive

        static func classify(_ data: Data, status: Int) -> Probe {
            guard let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return .occupied }
            if status == 401, let message = payload["error"] as? String,
               message.hasPrefix("remote authentication required") { return .locked }
            guard status == 200, let id = payload["node_id"] as? String, id.utf8.count == 64,
                  id.allSatisfy(\.isHexDigit), payload["node_name"] is String,
                  payload["version"] is String, payload["drivers"] is [Any] else { return .occupied }
            return .available
        }
    }

    private static let client: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.connectionProxyDictionary = [:]
        config.timeoutIntervalForRequest = 2
        config.timeoutIntervalForResource = 4
        return URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
    }()

    func probe() async -> Probe {
        do {
            let (data, response) = try await Self.client.data(from: url.appendingPathComponent("api/info"))
            guard let response = response as? HTTPURLResponse else { return .occupied }
            return Probe.classify(data, status: response.statusCode)
        } catch let error as URLError where error.code == .cannotConnectToHost {
            return .missing
        } catch {
            return .unresponsive
        }
    }
}

private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

/// A Finder launch normally has just /usr/bin:/bin:/usr/sbin:/sbin.
/// Resolve installed tools without sourcing interactive shell startup files.
func toolPath(home: URL, environment: [String: String]) -> String {
    let files = FileManager.default
    let nvm = environment["NVM_DIR"].map { URL(fileURLWithPath: $0) } ?? home.appendingPathComponent(".nvm")
    let requested = (try? String(contentsOf: nvm.appendingPathComponent("alias/default"), encoding: .utf8))?
        .trimmingCharacters(in: .whitespacesAndNewlines).drop(while: { $0 == "v" })
    let versions = nvm.appendingPathComponent("versions/node")
    let version = (try? files.contentsOfDirectory(atPath: versions.path))?
        .filter { name in
            guard name.range(of: #"^v[0-9]+\.[0-9]+\.[0-9]+$"#, options: .regularExpression) != nil else { return false }
            guard let requested, requested.first?.isNumber == true else { return true }
            return (name + ".").hasPrefix("v" + requested + ".")
        }.max { $0.compare($1, options: .numeric) == .orderedAscending }
    var paths = (environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin").split(separator: ":").map(String.init)
    var extras = [".local/bin", ".cargo/bin", ".bun/bin", ".npm-global/bin", "bin", ".nvm/current/bin"]
        .map { home.appendingPathComponent($0).path }
    if let version { extras.append(versions.appendingPathComponent(version + "/bin").path) }
    extras += ["/opt/homebrew/bin", "/usr/local/bin"]
    for path in extras where !paths.contains(path) && files.fileExists(atPath: path) { paths.append(path) }
    return paths.joined(separator: ":")
}

struct ConnectionIssue: LocalizedError {
    let message: String
    var errorDescription: String? { message }
    init(_ message: String) { self.message = message }
}

/// One startup per application, even when several windows open together.
/// Once running, the daemon belongs to the user and outlives the app.
@MainActor final class HostConnection {
    let host: LocalHost
    let home: URL
    let binary: URL
    private var startup: Task<Void, Error>?
    private(set) var process: Process?

    init(host: LocalHost, home: URL, binary: URL) {
        self.host = host
        self.home = home
        self.binary = binary
    }

    func connect() async throws {
        if let startup { return try await startup.value }
        let task = Task { try await startIfNeeded() }
        startup = task
        defer { startup = nil }
        try await task.value
    }

    private func startIfNeeded() async throws {
        var status = await host.probe()
        if status == .missing && host.mayStart && process?.isRunning != true {
            // A daemon started manually on another port must not have its
            // live sessions reconciled as cold by a second daemon.
            let db = home.appendingPathComponent(".wisp/wisp.db")
            if FileManager.default.fileExists(atPath: db.path) && Self.inUse(db) {
                throw ConnectionIssue("The Wisp database is already open. If your host uses another port, enter it in Local Connection. Otherwise, wait for startup and retry.")
            }
            try launch()
        } else if status == .missing && !host.mayStart {
            throw ConnectionIssue("Start your Wisp host on port \(host.port) and retry, or choose another port in Local Connection.")
        }
        // The HTTP listener binds before Wisp finishes probing the user's
        // installed agents. A cold CLI may take longer than a single probe.
        // Only retry the read. Never spawn a second process for a timeout.
        let deadline = ProcessInfo.processInfo.systemUptime + (process?.isRunning == true ? 30 : 10)
        var delay: UInt64 = 140_000_000
        while true {
            switch status {
            case .available, .locked: return
            case .occupied:
                throw ConnectionIssue("Another service answered on port \(host.port). Choose the port your local Wisp host uses. Nothing was stopped.")
            case .unresponsive, .missing:
                if ProcessInfo.processInfo.systemUptime >= deadline {
                    throw ConnectionIssue("Wisp isn’t responding on port \(host.port). Check the host and retry.")
                }
                if let process, !process.isRunning, process.terminationStatus != 0 {
                    throw ConnectionIssue("Wisp exited during startup. Run “wisp up --no-open” in Terminal to see the error, then retry.")
                }
            }
            try await Task.sleep(nanoseconds: delay)
            delay = min(delay + 100_000_000, 650_000_000)
            status = await host.probe()
        }
    }

    static func inUse(_ file: URL) -> Bool {
        var pid: pid_t = 0
        let found = proc_listpidspath(UInt32(PROC_ALL_PIDS), 0, file.path, 0, &pid, Int32(MemoryLayout<pid_t>.size))
        return found != 0
    }

    private func launch() throws {
        let child = Process()
        child.executableURL = binary
        child.currentDirectoryURL = home
        child.arguments = ["up", "--no-open", "--bind", "127.0.0.1:\(host.port)"]
        var env = ProcessInfo.processInfo.environment
        env["HOME"] = home.path
        env["PATH"] = toolPath(home: home, environment: env)
        if env["SHELL"] == nil, let shell = getpwuid(getuid())?.pointee.pw_shell {
            env["SHELL"] = String(cString: shell)
        }
        child.environment = env
        child.standardInput = FileHandle.nullDevice
        child.standardOutput = FileHandle.nullDevice
        child.standardError = FileHandle.nullDevice
        do { try child.run() }
        catch { throw ConnectionIssue("Couldn’t start the bundled Wisp host. Reinstall the app or start Wisp in Terminal.") }
        process = child
    }
}
