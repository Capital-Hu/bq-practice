import AppKit
import WebKit

// A native window around the local web app: starts `node server.js` from the
// repo, shows http://localhost:<port> in a WKWebView, and stops the server on quit.
// The repo folder and node binary are written into Info.plist by scripts/build-app.sh.

let info = Bundle.main.infoDictionary ?? [:]
let repo = info["BQRepoPath"] as? String ?? ""
let nodePath = info["BQNodePath"] as? String ?? "/usr/local/bin/node"
let port = ProcessInfo.processInfo.environment["PORT"] ?? "4173"
let appURL = URL(string: "http://localhost:\(port)")!

final class AppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate {
    var window: NSWindow!
    var web: WKWebView!
    var server: Process?
    var log = ""

    func applicationDidFinishLaunching(_ note: Notification) {
        buildMenu()
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default() // keeps localStorage (voice, auto-review) between launches
        config.mediaTypesRequiringUserActionForPlayback = []
        web = WKWebView(frame: .zero, configuration: config)
        web.uiDelegate = self
        web.navigationDelegate = self
        web.allowsMagnification = true

        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1100, height: 820),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "BQ Practice"
        window.contentView = web
        window.setFrameAutosaveName("BQPracticeMain")
        if !window.setFrameUsingName("BQPracticeMain") { window.center() }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        showMessage("Starting…")
        Task { await start() }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ app: NSApplication) -> Bool { true }

    func applicationWillTerminate(_ note: Notification) {
        stopServer()
    }

    // MARK: server

    func isUp() async -> Bool {
        var req = URLRequest(url: appURL.appendingPathComponent("index.html"), timeoutInterval: 1)
        req.httpMethod = "HEAD"
        return (try? await URLSession.shared.data(for: req)).map { ($0.1 as? HTTPURLResponse)?.statusCode == 200 } ?? false
    }

    /// True only when nothing listens on the port, not when the server is just slow.
    func isDown() async -> Bool {
        do { _ = try await URLSession.shared.data(for: URLRequest(url: appURL, timeoutInterval: 2)); return false }
        catch { return (error as? URLError)?.code == .cannotConnectToHost }
    }

    func start() async {
        if !(await isUp()) { // it may already be running, e.g. from `npm start`
            if let problem = launchServer() { return showMessage(problem) }
            var tries = 0
            while !(await isUp()) { // the first start builds the transcriber, which takes a while
                tries += 1
                if tries > 600 || server?.isRunning != true {
                    return showMessage("The server didn't start.<pre>\(escaped(log))</pre>")
                }
                try? await Task.sleep(for: .milliseconds(200))
            }
        }
        load()
        await keepServerRunning()
    }

    /// Replaces a server that went away (ours, or an `npm start` we were sharing).
    /// The page is left alone: it may hold a recording that is not saved yet.
    func keepServerRunning() async {
        while true {
            try? await Task.sleep(for: .seconds(2))
            guard await isDown() else { continue }
            stopServer()
            log = ""
            if let problem = launchServer() { NSLog("%@", problem) }
            for _ in 0..<50 where !(await isUp()) { try? await Task.sleep(for: .milliseconds(200)) }
        }
    }

    /// Closing its stdin makes the shell stop node and exit. Don't wait for it here:
    /// the shell only reacts once the pipe is closed, so waiting first would hang the app.
    func stopServer() {
        try? (server?.standardInput as? Pipe)?.fileHandleForWriting.close()
        server = nil
    }

    /// Starts node. Returns a message for the user if that is not possible.
    func launchServer() -> String? {
        guard FileManager.default.fileExists(atPath: repo + "/server.js") else {
            return "Can't find server.js in \(repo).<br>Rebuild the app with <code>npm run app</code> from the repo folder."
        }
        let p = Process()
        // The shell stops node when our end of its stdin closes, so the server
        // goes away even if this app is killed or crashes. The shell outlives a
        // node that crashes, so keepServerRunning() checks the port instead.
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        p.arguments = ["-c", "\"$0\" server.js </dev/null & pid=$!; trap 'kill $pid' TERM; read _; kill $pid", nodePath]
        p.standardInput = Pipe() // closed by stopServer()
        p.currentDirectoryURL = URL(fileURLWithPath: repo)
        var env = ProcessInfo.processInfo.environment
        let nodeDir = (nodePath as NSString).deletingLastPathComponent // so `npm run build` finds npm
        env["PATH"] = "\(nodeDir):/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin"
        env["PORT"] = port
        p.environment = env
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = pipe
        pipe.fileHandleForReading.readabilityHandler = { [weak self] h in
            let data = h.availableData
            if data.isEmpty { h.readabilityHandler = nil; return } // closed
            let s = String(decoding: data, as: UTF8.self)
            DispatchQueue.main.async { self?.log += s }
        }
        do { try p.run() } catch {
            return "Couldn't run node at \(nodePath): \(error.localizedDescription)<br>Rebuild the app with <code>npm run app</code>."
        }
        server = p
        return nil
    }

    func load() { web.load(URLRequest(url: appURL)) }

    func escaped(_ s: String) -> String {
        s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
    }

    func showMessage(_ html: String) {
        web.loadHTMLString("""
        <html><body style="font:15px -apple-system;color:#555;display:flex;align-items:center;justify-content:center;height:90vh;text-align:center">
        <div style="max-width:640px">\(html)</div></body></html>
        """, baseURL: nil)
    }

    // MARK: WKUIDelegate: microphone, confirm(), alert()

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(origin.host == "localhost" || origin.host == "127.0.0.1" ? .grant : .deny)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = NSAlert(); a.messageText = message
        a.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = NSAlert(); a.messageText = message
        a.addButton(withTitle: "OK"); a.addButton(withTitle: "Cancel")
        a.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    // Links to other sites open in the default browser.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = action.request.url, let host = url.host, host != appURL.host {
            NSWorkspace.shared.open(url); return decisionHandler(.cancel)
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, createWebViewWith config: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url { NSWorkspace.shared.open(url) }
        return nil
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { load() }

    // MARK: menu (Edit is needed for copy and paste in text fields)

    @objc func reload() { if server?.isRunning ?? true { load() } }

    func buildMenu() {
        let main = NSMenu()
        func add(_ title: String, _ items: [NSMenuItem]) {
            let item = NSMenuItem(); let m = NSMenu(title: title)
            items.forEach(m.addItem); item.submenu = m; main.addItem(item)
        }
        func item(_ t: String, _ a: Selector?, _ k: String, _ mods: NSEvent.ModifierFlags = .command) -> NSMenuItem {
            let i = NSMenuItem(title: t, action: a, keyEquivalent: k); i.keyEquivalentModifierMask = mods; return i
        }
        add("BQ Practice", [
            item("About BQ Practice", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), ""),
            .separator(),
            item("Hide BQ Practice", #selector(NSApplication.hide(_:)), "h"),
            item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
            .separator(),
            item("Quit BQ Practice", #selector(NSApplication.terminate(_:)), "q"),
        ])
        add("Edit", [
            item("Undo", Selector(("undo:")), "z"),
            item("Redo", Selector(("redo:")), "z", [.command, .shift]),
            .separator(),
            item("Cut", #selector(NSText.cut(_:)), "x"),
            item("Copy", #selector(NSText.copy(_:)), "c"),
            item("Paste", #selector(NSText.paste(_:)), "v"),
            item("Select All", #selector(NSText.selectAll(_:)), "a"),
        ])
        let r = item("Reload", #selector(reload), "r"); r.target = self
        add("View", [r,
            item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control])])
        add("Window", [
            item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("Close", #selector(NSWindow.performClose(_:)), "w"),
        ])
        NSApp.mainMenu = main
    }
}

@main
struct BQPracticeApp {
    static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        app.run()
    }
}
