#import <AppKit/AppKit.h>

extern bool nako_unlocked(void);
typedef void (*Completion)(bool restart);

// A separate nonactivating panel keeps the instructions visible while the user
// works in System Settings. Never read or manipulate the controls in Settings.
@interface NakoPermissionGuide : NSPanel
@property Completion complete;
@property (strong) NSTimer *timer;
@property NSTextField *step;
@property NSTextField *heading;
@property NSTextField *hint;
@property NSButton *settings;
@property NSButton *restart;
@property BOOL recording;
@end

static NakoPermissionGuide *guide;

@implementation NakoPermissionGuide
- (instancetype)init {
    self = [super initWithContentRect:NSMakeRect(0, 0, 304, 220)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskNonactivatingPanel
        backing:NSBackingStoreBuffered defer:NO];
    if (!self) return nil;
    self.title = @"Set up sharing";
    self.releasedWhenClosed = NO;
    self.floatingPanel = YES;
    self.level = NSFloatingWindowLevel;
    self.hidesOnDeactivate = NO;
    self.movableByWindowBackground = YES;
    self.collectionBehavior = NSWindowCollectionBehaviorMoveToActiveSpace | NSWindowCollectionBehaviorFullScreenAuxiliary;

    _step = [NSTextField labelWithString:@""];
    _step.textColor = NSColor.secondaryLabelColor;
    _step.font = [NSFont systemFontOfSize:11 weight:NSFontWeightMedium];
    _heading = [NSTextField labelWithString:@""];
    _heading.font = [NSFont boldSystemFontOfSize:17];
    _hint = [NSTextField wrappingLabelWithString:@""];
    _hint.preferredMaxLayoutWidth = 268;
    _hint.maximumNumberOfLines = 0;

    NSImageView *icon = [NSImageView imageViewWithImage:NSApp.applicationIconImage];
    [icon.widthAnchor constraintEqualToConstant:26].active = YES;
    [icon.heightAnchor constraintEqualToConstant:26].active = YES;
    NSTextField *name = [NSTextField labelWithString:@"Nako"];
    name.font = [NSFont boldSystemFontOfSize:13];
    NSImage *arrow = [NSImage imageWithSystemSymbolName:@"arrow.right" accessibilityDescription:nil];
    NSImageView *pointer = [NSImageView imageViewWithImage:arrow];
    pointer.contentTintColor = NSColor.controlAccentColor;
    NSSwitch *example = [NSSwitch new];
    example.state = NSControlStateValueOn;
    example.enabled = NO;
    example.accessibilityLabel = @"Example of the enabled switch in System Settings";
    NSStackView *row = [NSStackView stackViewWithViews:@[icon, name, [NSView new], pointer, example]];
    row.orientation = NSUserInterfaceLayoutOrientationHorizontal;
    row.alignment = NSLayoutAttributeCenterY;

    _settings = [NSButton buttonWithTitle:@"Open Settings" target:self action:@selector(openSettings:)];
    _restart = [NSButton buttonWithTitle:@"Restart Nako" target:self action:@selector(relaunch:)];
    NSStackView *buttons = [NSStackView stackViewWithViews:@[_restart, _settings]];
    buttons.orientation = NSUserInterfaceLayoutOrientationHorizontal;
    NSStackView *stack = [NSStackView stackViewWithViews:@[_step, _heading, row, _hint, buttons]];
    stack.orientation = NSUserInterfaceLayoutOrientationVertical;
    stack.alignment = NSLayoutAttributeLeading;
    stack.spacing = 10;
    stack.translatesAutoresizingMaskIntoConstraints = NO;
    [self.contentView addSubview:stack];
    [NSLayoutConstraint activateConstraints:@[
        [stack.leadingAnchor constraintEqualToAnchor:self.contentView.leadingAnchor constant:18],
        [stack.topAnchor constraintEqualToAnchor:self.contentView.topAnchor constant:16],
        [stack.widthAnchor constraintEqualToConstant:268],
        [row.widthAnchor constraintEqualToAnchor:stack.widthAnchor],
        [_hint.widthAnchor constraintEqualToAnchor:stack.widthAnchor],
    ]];
    return self;
}

- (void)close {
    [self.timer invalidate];
    self.timer = nil;
    [super close];
    if (guide == self) guide = nil;
}

- (void)finish:(bool)restart {
    Completion done = self.complete;
    [self close];
    done(restart);
}

- (void)relaunch:(id)sender {
    [self finish:true];
}

- (void)openSettings:(id)sender {
    NSString *pane = self.recording ? @"Privacy_ScreenCapture" : @"Privacy_Accessibility";
    NSString *url = [@"x-apple.systempreferences:com.apple.preference.security?" stringByAppendingString:pane];
    if (![NSWorkspace.sharedWorkspace openURL:[NSURL URLWithString:url]]) {
        self.hint.stringValue = @"Open System Settings → Privacy & Security. Choose the permission above and turn on Nako.";
    }
}

- (void)showStep:(BOOL)recording {
    self.recording = recording;
    self.step.stringValue = recording ? @"Step 2 of 2" : @"Step 1 of 2";
    self.heading.stringValue = recording ? @"Screen Recording" : @"Accessibility";
    self.hint.stringValue = recording
        ? @"In Screen & System Audio Recording, turn on Nako. If it’s already on, restart Nako and try sharing again."
        : @"In System Settings, turn on Nako to allow clicks and typing. If it’s missing, click + and choose Nako in Applications.";
    self.restart.hidden = !recording;
    [self orderFrontRegardless];
    // Register this app in the list on first use. On subsequent attempts the
    // system prompt may not reappear, so also link directly to the pane.
    bool granted = recording ? CGRequestScreenCaptureAccess() : CGRequestPostEventAccess();
    if (guide == self && !granted) [self openSettings:nil];
}

- (void)check:(NSTimer *)timer {
    if (guide != self) return;
    if (!nako_unlocked()) { [self close]; return; }
    BOOL input = CGPreflightPostEventAccess();
    if (input && CGPreflightScreenCaptureAccess()) {
        [self finish:false];
    } else if (!timer || input != self.recording) {
        [self showStep:input];
    }
}

- (void)start {
    NSScreen *screen = NSApp.mainWindow.screen ?: NSScreen.mainScreen;
    NSRect area = screen.visibleFrame;
    [self setFrameTopLeftPoint:NSMakePoint(NSMinX(area) + 16, NSMaxY(area) - 20)];
    [self check:nil];
    if (guide == self) {
        self.timer = [NSTimer scheduledTimerWithTimeInterval:0.6 target:self selector:@selector(check:) userInfo:nil repeats:YES];
    }
}
@end

void nako_guide_permissions(Completion done) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (guide) { [guide orderFrontRegardless]; [guide openSettings:nil]; return; }
        guide = [NakoPermissionGuide new];
        guide.complete = done;
        [guide start];
    });
}
