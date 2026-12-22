import Foundation
import UIKit

/// Hosts the Metal-backed `RuneView` created by `nako_ios_create_view()` and forwards
/// UIKit visibility and memory lifecycle events.
@MainActor
final class NakoRuneViewController: UIViewController {
    private var runeView: UIView?

    override func loadView() {
        guard let raw = nako_ios_create_view() else {
            assertionFailure("nako_ios_create_view() returned nil")
            let fallback = UIView()
            fallback.backgroundColor = UIColor(red: 9.0 / 255.0, green: 9.0 / 255.0, blue: 11.0 / 255.0, alpha: 1.0)
            self.view = fallback
            return
        }
        let view = Unmanaged<UIView>.fromOpaque(raw).takeRetainedValue()
        self.runeView = view
        self.view = view
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        resumeRendering()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        pauseRendering()
    }

    override func didReceiveMemoryWarning() {
        super.didReceiveMemoryWarning()
        guard let view = runeView else { return }
        rune_ios_view_memory_warning(Unmanaged.passUnretained(view).toOpaque())
    }

    func pauseRendering() {
        guard let view = runeView else { return }
        rune_ios_view_pause(Unmanaged.passUnretained(view).toOpaque())
    }

    func resumeRendering() {
        guard let view = runeView else { return }
        rune_ios_view_resume(Unmanaged.passUnretained(view).toOpaque())
    }
}
