import Foundation
import UIKit

@main
final class NakoAppDelegate: UIResponder, UIApplicationDelegate {
    private(set) static var authBridge: IosAuthBridge?
    private(set) static var audioBridge: IosAudioBridge?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        configureEnvironment()
        return true
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
        config.delegateClass = NakoSceneDelegate.self
        return config
    }

    func applicationWillTerminate(_ application: UIApplication) {
        Self.authBridge?.close()
        Self.authBridge = nil
        Self.audioBridge?.close()
        Self.audioBridge = nil
    }

    private func configureEnvironment() {
        let fm = FileManager.default
        if let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
            try? fm.createDirectory(at: appSupport, withIntermediateDirectories: true)
            setenv("NAKO_CONFIG_DIR", appSupport.path, 1)
        }
        if let caches = fm.urls(for: .cachesDirectory, in: .userDomainMask).first {
            try? fm.createDirectory(at: caches, withIntermediateDirectories: true)
            setenv("TMPDIR", caches.path, 1)
        }
        if Self.authBridge == nil, let bridge = IosAuthBridge.start() {
            Self.authBridge = bridge
            setenv("NAKO_IOS_AUTH_PORT", String(bridge.port), 1)
            setenv("NAKO_IOS_AUTH_TOKEN", bridge.token, 1)
        }
        if Self.audioBridge == nil, let bridge = IosAudioBridge() {
            Self.audioBridge = bridge
            setenv("NAKO_IOS_AUDIO_PORT", String(bridge.port), 1)
            setenv("NAKO_IOS_AUDIO_TOKEN", bridge.token, 1)
        }
    }
}

final class NakoSceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var rootController: NakoRuneViewController?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let controller = NakoRuneViewController()
        let window = UIWindow(windowScene: windowScene)
        window.rootViewController = controller
        window.makeKeyAndVisible()

        self.rootController = controller
        self.window = window
        NakoAppDelegate.authBridge?.setAnchorWindow(window)

        for ctx in connectionOptions.urlContexts {
            forwardOpenURL(ctx.url)
        }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        for ctx in URLContexts {
            forwardOpenURL(ctx.url)
        }
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        NakoAppDelegate.authBridge?.setAnchorWindow(window)
        rootController?.resumeRendering()
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        rootController?.resumeRendering()
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        rootController?.pauseRendering()
    }

    private func forwardOpenURL(_ url: URL) {
        url.absoluteString.withCString { cstr in
            _ = rune_ios_open_url(cstr)
        }
    }
}
