// Run a production desktop frontend in the macOS WebKit engine.
// The fixture substitutes device and IPC entry points, never credentials.
import AppKit
import Foundation
import WebKit

final class Results: NSObject, WKScriptMessageHandler {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let object = message.body as? [String: Any],
              let data = try? JSONSerialization.data(withJSONObject: object) else { exit(2) }
        FileHandle.standardOutput.write(data)
        exit(object["error"] == nil ? 0 : 2)
    }
}

let inputData = FileHandle.standardInput.readDataToEndOfFile()
let input = try JSONSerialization.jsonObject(with: inputData) as! [String: Any]
let application = NSApplication.shared
application.setActivationPolicy(.accessory)
let controller = WKUserContentController()
controller.add(Results(), name: "report")
controller.addUserScript(WKUserScript(source: input["probe"] as! String,
                                     injectionTime: .atDocumentStart, forMainFrameOnly: true))
let config = WKWebViewConfiguration()
config.userContentController = controller
config.websiteDataStore = .nonPersistent()
let frame = NSRect(x: 20, y: 20, width: 820, height: 560)
let window = NSWindow(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
let view = WKWebView(frame: frame, configuration: config)
window.contentView = view
window.ignoresMouseEvents = true
window.orderBack(nil)
view.loadHTMLString(input["html"] as! String, baseURL: URL(string: "https://fixture.invalid/"))
DispatchQueue.main.asyncAfter(deadline: .now() + (input["timeout"] as! Double)) {
    FileHandle.standardError.write(Data("Client measurement timed out\n".utf8))
    exit(2)
}
application.run()
