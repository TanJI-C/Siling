import AppKit

final class ToastHUD {
    private var panel: NSPanel?
    private var label: NSTextField?
    private var dismissWork: DispatchWorkItem?

    func show(_ message: String, duration: TimeInterval = 1.9) {
        DispatchQueue.main.async { [weak self] in
            self?.present(message: message, duration: duration)
        }
    }

    private func present(message: String, duration: TimeInterval) {
        dismissWork?.cancel()

        let hudPanel: NSPanel
        let textField: NSTextField

        if let existing = panel, let existingLabel = label {
            hudPanel = existing
            textField = existingLabel
        } else {
            let p = NSPanel(
                contentRect: NSRect(x: 0, y: 0, width: 320, height: 42),
                styleMask: [.borderless, .nonactivatingPanel],
                backing: .buffered,
                defer: false
            )
            p.isFloatingPanel = true
            p.level = .statusBar
            p.backgroundColor = .clear
            p.isOpaque = false
            p.hasShadow = true
            p.ignoresMouseEvents = true
            p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]

            let effect = NSVisualEffectView(frame: p.contentView!.bounds)
            effect.autoresizingMask = [.width, .height]
            effect.material = .hudWindow
            effect.state = .active
            effect.blendingMode = .behindWindow
            effect.wantsLayer = true
            effect.layer?.cornerRadius = 11
            effect.layer?.masksToBounds = true
            effect.layer?.borderWidth = 0.5
            effect.layer?.borderColor = NSColor.separatorColor.withAlphaComponent(0.35).cgColor

            let field = NSTextField(labelWithString: "")
            field.font = NSFont.systemFont(ofSize: 13, weight: .medium)
            field.textColor = .labelColor
            field.alignment = .center
            field.lineBreakMode = .byTruncatingTail
            field.translatesAutoresizingMaskIntoConstraints = false
            effect.addSubview(field)
            NSLayoutConstraint.activate([
                field.leadingAnchor.constraint(equalTo: effect.leadingAnchor, constant: 16),
                field.trailingAnchor.constraint(equalTo: effect.trailingAnchor, constant: -16),
                field.centerYAnchor.constraint(equalTo: effect.centerYAnchor),
            ])

            p.contentView = effect
            self.panel = p
            self.label = field
            hudPanel = p
            textField = field
        }

        textField.stringValue = message
        textField.sizeToFit()
        let width = min(max(textField.frame.width + 36, 180), 460)
        let height: CGFloat = 40

        let mouseLoc = NSEvent.mouseLocation
        let screen = NSScreen.screens.first(where: { NSMouseInRect(mouseLoc, $0.frame, false) }) ?? NSScreen.main
        if let visible = screen?.visibleFrame {
            let x = visible.maxX - width - 22
            let y = visible.maxY - height - 22
            hudPanel.setFrame(NSRect(x: x, y: y, width: width, height: height), display: true)
        }

        hudPanel.alphaValue = 0
        hudPanel.orderFrontRegardless()
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.14
            hudPanel.animator().alphaValue = 1
        }

        let work = DispatchWorkItem { [weak hudPanel] in
            guard let hudPanel else { return }
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.22
                hudPanel.animator().alphaValue = 0
            }, completionHandler: {
                hudPanel.orderOut(nil)
            })
        }
        dismissWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + duration, execute: work)
    }
}
