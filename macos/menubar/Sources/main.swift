// ckanban status: the menu bar app. Shows the ckanban icon with a dot (red: a run looks stuck, orange: a run needs
// you, none otherwise) and a menu of what every board is doing, read from the board's GET /api/activity every few
// seconds. A click on a row opens that ticket. Read only: it never changes anything on the board.
// See macos/menubar/README.md. Built with scripts/build-menubar.sh (no Xcode project).

import AppKit
import ServiceManagement

// MARK: - Board address

/// The board's address as its background service sees it: the launchd plist's CKANBAN_PORT / CKANBAN_HOME first,
/// then config.json's `port`, else 7777 (the same order as `daemon_root_and_port` in rust/src/cli/launchd.rs).
func boardBase() -> URL {
  // Development and screenshots: CKANBAN_STATUS_URL points the app at another board.
  if let u = ProcessInfo.processInfo.environment["CKANBAN_STATUS_URL"], let url = URL(string: u) { return url }
  let fm = FileManager.default
  let home = fm.homeDirectoryForCurrentUser
  var env: [String: String] = [:]
  let plist = home.appendingPathComponent("Library/LaunchAgents/io.ckanban.daemon.plist")
  if let data = try? Data(contentsOf: plist),
    let obj = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
    let e = obj["EnvironmentVariables"] as? [String: String]
  {
    env = e
  }
  if let p = env["CKANBAN_PORT"].flatMap({ Int($0.trimmingCharacters(in: .whitespaces)) }), p > 0 {
    return URL(string: "http://localhost:\(p)")!
  }
  let root: URL
  if let h = env["CKANBAN_HOME"], !h.isEmpty {
    root = URL(fileURLWithPath: h)
  } else {
    root = URL(fileURLWithPath: env["HOME"] ?? home.path).appendingPathComponent(".claude-kanban")
  }
  if let data = try? Data(contentsOf: root.appendingPathComponent("config.json")),
    let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
    let p = obj["port"] as? Int, p > 0
  {
    return URL(string: "http://localhost:\(p)")!
  }
  return URL(string: "http://localhost:7777")!
}

// MARK: - What the board answers

struct Item: Decodable {
  let state: String
  let kind: String
  let profile: String
  let profileName: String?
  let id: String?
  let title: String?
  let startedAt: String?
  let lastOutputAt: String?
}

struct Activity: Decodable {
  let items: [Item]
}

enum Status {
  /// No answer yet (just started).
  case unknown
  /// The board isn't answering.
  case down
  case up(Activity)
}

// MARK: - Drawing

enum Palette {
  static let stuck = NSColor.systemRed
  static let needs = NSColor.systemOrange
  static let working = NSColor.systemGreen
}

/// The ckanban mark (cards in columns, one leaving the last column) as a template image, so macOS tints it for a
/// light or dark menu bar. Geometry from web/public/icon.svg.
func markImage() -> NSImage {
  let size = NSSize(width: 18, height: 18)
  let img = NSImage(size: size, flipped: true) { _ in
    NSColor.black.setFill()
    let s: CGFloat = 18.0 / 22.0
    let o: CGFloat = -4.5
    func card(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, alpha: CGFloat = 1, rotate: CGFloat = 0) {
      let r = NSRect(x: (x + o) * s, y: (y + o) * s, width: w * s, height: w * s)
      let path = NSBezierPath(roundedRect: r, xRadius: 1.4 * s, yRadius: 1.4 * s)
      if rotate != 0 {
        let t = NSAffineTransform()
        t.translateX(by: r.midX, yBy: r.midY)
        t.rotate(byDegrees: rotate)
        t.translateX(by: -r.midX, yBy: -r.midY)
        path.transform(using: t as AffineTransform)
      }
      NSColor.black.withAlphaComponent(alpha).setFill()
      path.fill()
    }
    card(6, 6.5, 5.5)
    card(6, 13.25, 5.5)
    card(6, 20, 5.5)
    card(13.25, 20, 5.5)
    card(20.5, 20, 5.5, alpha: 0.3)
    card(20.5, 14.2, 6, rotate: -14)
    return true
  }
  img.isTemplate = true
  return img
}

/// A small filled circle for a menu row or the summary line.
func dotImage(_ color: NSColor, diameter: CGFloat = 8) -> NSImage {
  let img = NSImage(size: NSSize(width: diameter, height: diameter), flipped: false) { r in
    color.setFill()
    NSBezierPath(ovalIn: r.insetBy(dx: 0.5, dy: 0.5)).fill()
    return true
  }
  img.isTemplate = false
  return img
}

/// The dot on the menu bar icon: a coloured circle with a ring in the bar's colour, drawn over the template mark.
final class BadgeView: NSView {
  var color: NSColor? { didSet { needsDisplay = true; isHidden = color == nil } }
  override func draw(_ dirtyRect: NSRect) {
    guard let color else { return }
    let r = bounds.insetBy(dx: 0.5, dy: 0.5)
    NSColor.windowBackgroundColor.setFill()
    NSBezierPath(ovalIn: r).fill()
    color.setFill()
    NSBezierPath(ovalIn: r.insetBy(dx: 1.2, dy: 1.2)).fill()
  }
  override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

// MARK: - Times

let isoFrac: ISO8601DateFormatter = {
  let f = ISO8601DateFormatter()
  f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  return f
}()
let isoPlain = ISO8601DateFormatter()

func parseDate(_ s: String?) -> Date? {
  guard let s else { return nil }
  return isoFrac.date(from: s) ?? isoPlain.date(from: s)
}

/// "1 min", "14 min", "2 h 5 min".
func span(since date: Date?) -> String {
  guard let date else { return "" }
  let m = max(1, Int(Date().timeIntervalSince(date) / 60))
  if m < 60 { return "\(m) min" }
  return m % 60 == 0 ? "\(m / 60) h" : "\(m / 60) h \(m % 60) min"
}

// MARK: - The app

final class App: NSObject, NSApplicationDelegate, NSMenuDelegate {
  let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  let badge = BadgeView(frame: NSRect(x: 0, y: 0, width: 8, height: 8))
  let menu = NSMenu()
  var status: Status = .unknown
  var base = boardBase()
  var timer: Timer?
  var inFlight = false
  var shownOnce = false
  let session: URLSession = {
    let c = URLSessionConfiguration.ephemeral
    c.timeoutIntervalForRequest = 3
    c.timeoutIntervalForResource = 4
    c.requestCachePolicy = .reloadIgnoringLocalCacheData
    c.connectionProxyDictionary = [:]
    return URLSession(configuration: c)
  }()
  /// How often to ask the board (seconds); the timer's tolerance lets macOS group wake-ups.
  let every: TimeInterval = 5

  func applicationDidFinishLaunching(_ note: Notification) {
    if let button = item.button {
      button.image = markImage()
      button.imagePosition = .imageOnly
      button.toolTip = "ckanban"
      button.setAccessibilityLabel("ckanban status")
      badge.isHidden = true
      button.addSubview(badge)
      layoutBadge()
    }
    menu.delegate = self
    menu.autoenablesItems = false
    item.menu = menu
    firstRunLogin()
    render()
    poll()
    let t = Timer(timeInterval: every, repeats: true) { [weak self] _ in self?.poll() }
    t.tolerance = 2
    RunLoop.main.add(t, forMode: .common)
    timer = t
  }

  func layoutBadge() {
    guard let button = item.button else { return }
    let b = button.bounds
    badge.frame = NSRect(x: b.midX + 3, y: b.midY - 9, width: 8, height: 8)
    if !button.isFlipped { badge.frame.origin.y = b.midY + 1 }
  }

  // MARK: Polling

  func poll() {
    if inFlight { return }
    inFlight = true
    if case .up = status {} else { base = boardBase() }
    var req = URLRequest(url: base.appendingPathComponent("api/activity"))
    req.setValue("application/json", forHTTPHeaderField: "Accept")
    session.dataTask(with: req) { [weak self] data, resp, _ in
      var next: Status = .down
      if let data, (resp as? HTTPURLResponse)?.statusCode == 200,
        let a = try? JSONDecoder().decode(Activity.self, from: data)
      {
        next = .up(a)
      }
      DispatchQueue.main.async {
        guard let self else { return }
        self.inFlight = false
        self.status = next
        self.render()
        // Checks: CKANBAN_STATUS_DUMP=1 prints the icon's dot and the menu after the first answer, then quits.
        if ProcessInfo.processInfo.environment["CKANBAN_STATUS_DUMP"] != nil {
          self.fill(self.menu)
          let dot = self.badge.color == Palette.stuck ? "red" : self.badge.color == Palette.needs ? "orange" : "none"
          print("icon: dot \(dot), dimmed \(self.item.button?.appearsDisabled ?? false)")
          for i in self.menu.items {
            if ProcessInfo.processInfo.environment["CKANBAN_STATUS_DUMP"] == "details",
              let path = i.representedObject as? String
            {
              let fields = ["path": path, "visible": i.attributedTitle?.string ?? "",
                            "tip": i.toolTip ?? "", "label": i.accessibilityLabel() ?? ""]
              if let data = try? JSONEncoder().encode(fields) { print(String(decoding: data, as: UTF8.self)) }
            }
            print(i.isSeparatorItem ? "----" : "\(i.isEnabled ? "" : "(off) ")\(i.attributedTitle?.string.replacingOccurrences(of: "\t", with: "  |  ") ?? i.title)\(i.state == .on ? "  ✓" : "")\(i.keyEquivalent.isEmpty ? "" : "  ⌘" + i.keyEquivalent.uppercased())")
          }
          exit(0)
        }
        // Screenshots: CKANBAN_STATUS_OPEN_MENU=1 opens the menu after the first answer.
        if !self.shownOnce && ProcessInfo.processInfo.environment["CKANBAN_STATUS_OPEN_MENU"] != nil {
          self.shownOnce = true
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.item.button?.performClick(nil) }
        }
      }
    }.resume()
  }

  // MARK: Showing

  func items(_ state: String) -> [Item] {
    if case .up(let a) = status { return a.items.filter { $0.state == state } }
    return []
  }

  func render() {
    guard let button = item.button else { return }
    layoutBadge()
    switch status {
    case .unknown:
      button.appearsDisabled = false
      badge.color = nil
      button.toolTip = "ckanban"
    case .down:
      button.appearsDisabled = true
      badge.color = nil
      button.toolTip = "ckanban: can’t reach the board"
    case .up:
      button.appearsDisabled = false
      let stuck = items("stuck").count, needs = items("needs_you").count, working = items("working").count
      badge.color = stuck > 0 ? Palette.stuck : needs > 0 ? Palette.needs : nil
      var parts: [String] = []
      if needs > 0 { parts.append("\(needs) need\(needs == 1 ? "s" : "") you") }
      if stuck > 0 { parts.append("\(stuck) stuck") }
      if working > 0 { parts.append("\(working) working") }
      button.toolTip = parts.isEmpty ? "ckanban: nothing running" : "ckanban: " + parts.joined(separator: ", ")
    }
    if menuOpen { fill(menu) }
  }

  var menuOpen = false
  func menuWillOpen(_ menu: NSMenu) {
    menuOpen = true
    poll()
  }
  func menuDidClose(_ menu: NSMenu) { menuOpen = false }
  func menuNeedsUpdate(_ menu: NSMenu) { fill(menu) }

  let rowWidth: CGFloat = 380

  func fill(_ menu: NSMenu) {
    menu.removeAllItems()
    menu.minimumWidth = rowWidth + 30
    switch status {
    case .unknown:
      menu.addItem(note("Checking the board…"))
    case .down:
      menu.addItem(note("Can’t reach the board"))
      menu.addItem(note("Retrying automatically.", small: true))
    case .up:
      let needs = items("needs_you"), stuck = items("stuck"), working = items("working")
      menu.addItem(summary(working: working.count, needs: needs.count, stuck: stuck.count))
      if needs.isEmpty && stuck.isEmpty && working.isEmpty {
        menu.addItem(.separator())
        menu.addItem(note("Nothing running right now"))
      }
      section("Needs you", needs, Palette.needs) { _ in "" }
      section("Looks stuck", stuck, Palette.stuck) {
        let time = span(since: parseDate($0.lastOutputAt))
        return time.isEmpty ? "" : "quiet " + time
      }
      section("Working", working, Palette.working) { span(since: parseDate($0.startedAt)) }
    }
    menu.addItem(.separator())
    if case .up = status {
      let open = NSMenuItem(title: "Open board", action: #selector(openBoard), keyEquivalent: "o")
      open.target = self
      menu.addItem(open)
    }
    let login = NSMenuItem(title: "Open at login", action: #selector(toggleLogin), keyEquivalent: "")
    login.target = self
    login.state = LoginItem.isOn ? .on : .off
    menu.addItem(login)
    let quit = NSMenuItem(title: "Quit ckanban status", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    menu.addItem(quit)
  }

  func note(_ text: String, small: Bool = false) -> NSMenuItem {
    let i = NSMenuItem(title: text, action: nil, keyEquivalent: "")
    i.isEnabled = false
    if small {
      i.attributedTitle = NSAttributedString(string: text, attributes: [.font: NSFont.menuFont(ofSize: 11), .foregroundColor: NSColor.secondaryLabelColor])
    }
    return i
  }

  func summary(working: Int, needs: Int, stuck: Int) -> NSMenuItem {
    let s = NSMutableAttributedString()
    let font = NSFont.menuFont(ofSize: 12)
    func part(_ color: NSColor, _ text: String) {
      if s.length > 0 { s.append(NSAttributedString(string: "    ", attributes: [.font: font])) }
      let a = NSTextAttachment()
      a.image = dotImage(color)
      a.bounds = NSRect(x: 0, y: 0, width: 8, height: 8)
      s.append(NSAttributedString(attachment: a))
      s.append(NSAttributedString(string: " " + text, attributes: [.font: font, .foregroundColor: NSColor.secondaryLabelColor]))
    }
    part(Palette.working, "\(working) working")
    part(Palette.needs, "\(needs) need\(needs == 1 ? "s" : "") you")
    part(Palette.stuck, "\(stuck) stuck")
    let i = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    i.attributedTitle = s
    i.isEnabled = false
    return i
  }

  func section(_ title: String, _ rows: [Item], _ color: NSColor, sub: (Item) -> String) {
    guard !rows.isEmpty else { return }
    menu.addItem(.separator())
    let h: NSMenuItem
    if #available(macOS 14.0, *) {
      h = NSMenuItem.sectionHeader(title: title)
    } else {
      h = note(title)
      h.attributedTitle = NSAttributedString(string: title, attributes: [.font: NSFont.boldSystemFont(ofSize: 11), .foregroundColor: NSColor.secondaryLabelColor])
    }
    menu.addItem(h)
    let labels = rows.map { RowLabel($0, state: title, time: sub($0), width: rowWidth) }
    let groups = Dictionary(grouping: labels.indices) { labels[$0].title + "\t" + labels[$0].detail }
    var references = [Int: String]()
    for group in groups.values where group.count > 1 {
      let paths = Set(group.map { labels[$0].path })
      guard paths.count > 1 else { continue }
      // Keep the ticket or board ending. Break ties independently of poll order.
      let endings = Dictionary(grouping: paths) { path in
        String((path.split(separator: "/").last ?? "").suffix(4))
      }
      var byPath = [String: String]()
      for (ending, matches) in endings {
        for (index, path) in matches.sorted().enumerated() {
          byPath[path] = matches.count == 1 ? ending : "\(ending)-\(index + 1)"
        }
      }
      for index in group { references[index] = byPath[labels[index].path] }
    }
    for index in labels.indices { menu.addItem(row(labels[index], color, references[index])) }
  }

  struct RowLabel {
    let path: String
    let fullTitle: String
    let title: String
    let detail: String
    let description: String
    static let font = NSFont.menuFont(ofSize: 0)
    static let small = NSFont.menuFont(ofSize: 12)

    init(_ r: Item, state: String, time: String, width: CGFloat) {
      path = r.id.map { "\(r.profile)/\($0)" } ?? r.profile
      fullTitle = r.title ?? r.id ?? "Untitled"
      let board = r.profileName.flatMap { $0.isEmpty ? nil : $0 } ?? r.profile
      let shortBoard = App.fit(board, font: Self.small, width: 96)
      detail = time.isEmpty ? shortBoard : shortBoard + " · " + time
      let available = width - (detail as NSString).size(withAttributes: [.font: Self.small]).width - 24
      title = App.fit(fullTitle, font: Self.font, width: available)
      let kind = ["huddle": "huddle", "job": "scheduled command", "chat": "chat reply"][r.kind]
      description = [fullTitle, board, state, time, kind].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }
  }

  func row(_ label: RowLabel, _ color: NSColor, _ reference: String?) -> NSMenuItem {
    let font = RowLabel.font
    let small = RowLabel.small
    let suffix = reference.map { " #" + $0 } ?? ""
    let sub = label.detail + suffix
    let available = rowWidth - (sub as NSString).size(withAttributes: [.font: small]).width - 24
    let title = reference == nil ? label.title : Self.fit(label.fullTitle, font: font, width: available)
    let para = NSMutableParagraphStyle()
    para.tabStops = [NSTextTab(textAlignment: .right, location: rowWidth)]
    let s = NSMutableAttributedString(string: title, attributes: [.font: font, .paragraphStyle: para])
    s.append(NSAttributedString(string: "\t" + sub, attributes: [.font: small, .foregroundColor: NSColor.labelColor, .paragraphStyle: para]))
    let i = NSMenuItem(title: title, action: #selector(openRow(_:)), keyEquivalent: "")
    i.attributedTitle = s
    i.image = dotImage(color)
    i.target = self
    i.representedObject = label.path
    i.toolTip = label.description + suffix
    i.setAccessibilityLabel(label.description + suffix)
    return i
  }

  /// Measure a bounded number of whole graphemes, retaining both ends.
  static func fit(_ text: String, font: NSFont, width: CGFloat) -> String {
    let attrs: [NSAttributedString.Key: Any] = [.font: font]
    func fits(_ s: String) -> Bool { (s as NSString).size(withAttributes: attrs).width <= width }
    let limit = 128
    let start = text.prefix(limit)
    if start.endIndex == text.endIndex && fits(text) { return text }
    let end = text.suffix(limit)
    func shortened(_ n: Int) -> String {
      String(start.prefix((n + 1) / 2)) + "…" + String(end.suffix(n / 2))
    }
    var low = 0, high = start.count
    while high - low > 1 {
      let mid = (low + high) / 2
      if fits(shortened(mid)) { low = mid } else { high = mid }
    }
    return shortened(low)
  }

  // MARK: Actions

  /// `<board>/#/<board slug>/<ticket id>`, the board page's own address for a ticket.
  @objc func openRow(_ sender: NSMenuItem) {
    guard let path = sender.representedObject as? String else { return }
    let enc = path.split(separator: "/").map { String($0).addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_.~"))) ?? String($0) }
    if let url = URL(string: base.absoluteString + "/#/" + enc.joined(separator: "/")) { NSWorkspace.shared.open(url) }
  }

  @objc func openBoard() {
    NSWorkspace.shared.open(base)
  }

  @objc func toggleLogin() {
    LoginItem.set(!LoginItem.isOn)
  }

  /// The installer starts the app once; the first start turns Open at login on. After that it is the user's choice.
  func firstRunLogin() {
    let key = "loginItemChosen"
    if UserDefaults.standard.bool(forKey: key) || ProcessInfo.processInfo.environment["CKANBAN_STATUS_NO_LOGIN"] != nil { return }
    UserDefaults.standard.set(true, forKey: key)
    LoginItem.set(true)
  }
}

// MARK: - Open at login

/// macOS 13 and later: the app's own login item (System Settings > General > Login Items). Earlier: a small
/// LaunchAgent that opens the app at login.
enum LoginItem {
  static var agent: URL {
    FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/LaunchAgents/io.ckanban.status.plist")
  }

  static var isOn: Bool {
    if #available(macOS 13.0, *) { return SMAppService.mainApp.status == .enabled }
    return FileManager.default.fileExists(atPath: agent.path)
  }

  static func set(_ on: Bool) {
    if #available(macOS 13.0, *) {
      do {
        if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
      } catch {
        NSLog("ckanban status: open at login: \(error.localizedDescription)")
      }
      return
    }
    if on {
      let plist: [String: Any] = [
        "Label": "io.ckanban.status",
        "ProgramArguments": ["/usr/bin/open", "-a", Bundle.main.bundlePath],
        "RunAtLoad": true,
      ]
      try? FileManager.default.createDirectory(at: agent.deletingLastPathComponent(), withIntermediateDirectories: true)
      if let data = try? PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0) { try? data.write(to: agent) }
    } else {
      try? FileManager.default.removeItem(at: agent)
    }
  }
}

// MARK: - Start

// `--login off`: turn Open at login off and quit (used by `ckanban uninstall`).
let args = CommandLine.arguments
if let i = args.firstIndex(of: "--login"), i + 1 < args.count {
  LoginItem.set(args[i + 1] == "on")
  exit(0)
}

let app = NSApplication.shared
let delegate = App()
app.delegate = delegate
app.setActivationPolicy(.accessory)
if let a = ProcessInfo.processInfo.environment["CKANBAN_STATUS_APPEARANCE"] {
  app.appearance = NSAppearance(named: a == "dark" ? .darkAqua : .aqua)
}
app.run()
