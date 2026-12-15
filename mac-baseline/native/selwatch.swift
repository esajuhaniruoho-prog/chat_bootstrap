// selwatch — copy-on-select helper for convey chat (lib/copy-select.mjs).
// Prints the selected text of the focused terminal window each time the user FINISHES a mouse selection
// (button released). Reads AXSelectedText via Accessibility, so the terminal's own selection and
// scrollback keep working. Only reports while the focused window's title contains argv[1] (this chat).
// Copying on release, not on every change: the chat redraws under a selection, and a redraw must
// never re-copy different text.
import Cocoa
import ApplicationServices

if CommandLine.arguments.contains("--probe") { print(AXIsProcessTrusted() ? "trusted" : "untrusted"); exit(0) }
let marker = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ""
setvbuf(stdout, nil, _IOLBF, 0)

func attr(_ e: AXUIElement, _ a: String) -> AnyObject? {
  var v: AnyObject?
  return AXUIElementCopyAttributeValue(e, a as CFString, &v) == .success ? v : nil
}
func focusedSelection() -> String? {
  guard let app = NSWorkspace.shared.frontmostApplication else { return nil }
  let ax = AXUIElementCreateApplication(app.processIdentifier)
  if !marker.isEmpty {
    guard let w = attr(ax, kAXFocusedWindowAttribute), let t = attr(w as! AXUIElement, kAXTitleAttribute) as? String,
          t.contains(marker) else { return nil }
  }
  guard let f = attr(ax, kAXFocusedUIElementAttribute) else { return nil }
  return attr(f as! AXUIElement, kAXSelectedTextAttribute) as? String
}

var wasDown = false, last = ""
while true {
  usleep(60_000)
  let down = NSEvent.pressedMouseButtons & 1 == 1
  if down { wasDown = true; continue }
  if !wasDown { continue }
  wasDown = false
  usleep(40_000) // let the terminal commit the final selection
  guard let sel = focusedSelection(), !sel.isEmpty else { last = ""; continue }
  if sel == last { continue } // a plain click inside an existing selection
  last = sel
  print(sel.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\n", with: "\\n"))
}
