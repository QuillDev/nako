#import <AppKit/AppKit.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <unistd.h>

bool nako_unlocked(void) {
    @autoreleasepool {
        NSDictionary *session = CFBridgingRelease(CGSessionCopyCurrentDictionary());
        return geteuid() != 0 && [session[(__bridge NSString *)kCGSessionOnConsoleKey] boolValue]
            && [session[(__bridge NSString *)kCGSessionLoginDoneKey] boolValue]
            && ![session[@"CGSSessionScreenIsLocked"] boolValue]
            && !CGDisplayIsAsleep(CGMainDisplayID());
    }
}

// Rune also runs on macOS versions that predate ScreenCaptureKit. Don't link
// the framework at launch or require updates for users who don't share.
bool nako_supported(void) {
    if (@available(macOS 14, *)) {
        static bool supported;
        static dispatch_once_t once;
        dispatch_once(&once, ^{
            @autoreleasepool {
                NSBundle *kit = [NSBundle bundleWithPath:@"/System/Library/Frameworks/ScreenCaptureKit.framework"];
                supported = [kit load] && NSClassFromString(@"SCScreenshotManager") != Nil;
            }
        });
        return supported;
    }
    return false;
}

uint32_t nako_primary(int32_t *width, int32_t *height) {
    CGDirectDisplayID display = CGMainDisplayID();
    CGSize size = CGDisplayBounds(display).size;
    *width = size.width;
    *height = size.height;
    return display;
}

// Reuse only the display filter, never a running stream or an image. Capture
// and single-frame jobs on different blocking workers can share the filter.
static id cachedFilter;
static uint32_t cachedDisplay;
static CGSize cachedSize;

bool nako_prepare(uint32_t displayID, int32_t width, int32_t height) {
    if (@available(macOS 14, *)) {
        @autoreleasepool {
            CGSize size = CGSizeMake(width, height);
            @synchronized (NSClassFromString(@"SCScreenshotManager")) {
                if (cachedFilter && cachedDisplay == displayID && CGSizeEqualToSize(size, cachedSize)) return true;
            }
            dispatch_semaphore_t done = dispatch_semaphore_create(0);
            __block SCContentFilter *filter;
            [NSClassFromString(@"SCShareableContent") getShareableContentWithCompletionHandler:
                ^(SCShareableContent *content, NSError *error) {
                for (SCDisplay *display in content.displays) {
                    if (display.displayID != displayID || error) continue;
                    filter = [[NSClassFromString(@"SCContentFilter") alloc]
                        initWithDisplay:display excludingWindows:@[]];
                    break;
                }
                dispatch_semaphore_signal(done);
            }];
            if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC)) || !filter) return false;
            @synchronized (NSClassFromString(@"SCScreenshotManager")) {
                cachedFilter = filter;
                cachedDisplay = displayID;
                cachedSize = size;
            }
            return true;
        }
    }
    return false;
}

bool nako_capture(uint32_t displayID, uint32_t w, uint32_t h, uint8_t *pixels) {
    if (@available(macOS 14, *)) {
        @autoreleasepool {
            SCContentFilter *filter;
            Class manager = NSClassFromString(@"SCScreenshotManager");
            @synchronized (manager) {
                if (!cachedFilter || cachedDisplay != displayID || displayID != CGMainDisplayID()) return false;
                filter = cachedFilter;
            }
            SCStreamConfiguration *config = [NSClassFromString(@"SCStreamConfiguration") new];
            config.width = w;
            config.height = h;
            config.showsCursor = YES;
            dispatch_semaphore_t done = dispatch_semaphore_create(0);
            __block id result;
            [manager captureImageWithFilter:filter configuration:config completionHandler:^(CGImageRef image, NSError *error) {
                if (!error) result = (__bridge id)image;
                dispatch_semaphore_signal(done);
            }];
            if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC))
                || !result || !nako_unlocked()) {
                @synchronized (manager) {
                    if (cachedFilter == filter) cachedFilter = nil;
                }
                return false;
            }
            CGColorSpaceRef color = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
            CGContextRef ctx = CGBitmapContextCreate(pixels, w, h, 8, w * 4, color,
                kCGImageAlphaNoneSkipFirst | kCGBitmapByteOrder32Little);
            CGColorSpaceRelease(color);
            if (!ctx) return false;
            CGContextDrawImage(ctx, CGRectMake(0, 0, w, h), (__bridge CGImageRef)result);
            CGContextRelease(ctx);
            return true;
        }
    }
    return false;
}

static bool onScreen(CGPoint point) {
    return nako_unlocked() && CGRectContainsPoint(CGDisplayBounds(CGMainDisplayID()), point);
}

// Minimizing leaves this app frontmost, so keys would go nowhere.
void nako_step_aside(void) {
    @autoreleasepool {
        if (!NSThread.isMainThread || !NSApp.isActive) return;
        NSRunningApplication *next;
        NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
            kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
        for (NSDictionary *window in windows) {
            int pid = [window[(id)kCGWindowOwnerPID] intValue];
            if (pid == getpid() || [window[(id)kCGWindowLayer] intValue] != 0) continue;
            NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
            if (app.activationPolicy != NSApplicationActivationPolicyRegular) continue;
            next = app;
            break;
        }
        if (!next) next = [NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.apple.finder"].firstObject;
        if (!next) return;
        if (@available(macOS 14, *)) [NSApp yieldActivationToApplication:next];
        [next activateWithOptions:0];
    }
}

static void post(CGEventRef event, uint8_t modifiers) {
    CGEventFlags flags = 0;
    if (modifiers & 1) flags |= kCGEventFlagMaskControl;
    if (modifiers & 2) flags |= kCGEventFlagMaskShift;
    if (modifiers & 4) flags |= kCGEventFlagMaskAlternate;
    if (modifiers & 8) flags |= kCGEventFlagMaskCommand;
    CGEventSetFlags(event, flags);
    CGEventPost(kCGHIDEventTap, event);
    CFRelease(event);
}

bool nako_cursor(int32_t *x, int32_t *y) {
    CGEventRef event = CGEventCreate(NULL);
    if (!event) return false;
    CGPoint point = CGEventGetLocation(event);
    CFRelease(event);
    *x = point.x;
    *y = point.y;
    return true;
}

static bool mouse(CGPoint point, bool right, CGEventType type, int count, uint8_t modifiers) {
    CGEventRef event = CGEventCreateMouseEvent(NULL, type, point, right ? kCGMouseButtonRight : kCGMouseButtonLeft);
    if (!event) return false;
    CGEventSetIntegerValueField(event, kCGMouseEventClickState, count);
    post(event, modifiers);
    return true;
}

bool nako_motion(int32_t x, int32_t y, bool drag, bool right, uint8_t modifiers) {
    CGPoint point = CGPointMake(x, y);
    CGEventType type = !drag ? kCGEventMouseMoved : right ? kCGEventRightMouseDragged : kCGEventLeftMouseDragged;
    return onScreen(point) && mouse(point, right, type, 0, modifiers);
}

bool nako_button(int32_t x, int32_t y, bool right, bool down, uint8_t count, uint8_t modifiers) {
    CGPoint point = CGPointMake(x, y);
    if (down ? !onScreen(point) : !nako_unlocked()) return false;
    CGEventType type = right ? (down ? kCGEventRightMouseDown : kCGEventRightMouseUp)
                             : (down ? kCGEventLeftMouseDown : kCGEventLeftMouseUp);
    return mouse(point, right, type, count, modifiers);
}

bool nako_pointer(uint8_t action, int32_t x, int32_t y) {
    if (!nako_motion(x, y, false, false, 0)) return false;
    if (action == 0) return true;
    for (int i = 1; i <= (action == 3 ? 2 : 1); i++) {
        if (!nako_button(x, y, action == 2, true, i, 0) || !nako_button(x, y, action == 2, false, i, 0)) return false;
    }
    return true;
}

bool nako_scroll(int32_t x, int32_t y, int32_t dx, int32_t dy, uint8_t modifiers) {
    CGPoint point = CGPointMake(x, y);
    if (!onScreen(point)) return false;
    CGEventRef event = CGEventCreateScrollWheelEvent2(NULL, kCGScrollEventUnitPixel, 2, -dy, -dx, 0);
    if (!event) return false;
    CGEventSetLocation(event, point);
    post(event, modifiers);
    return true;
}

bool nako_key(uint8_t modifiers, uint16_t code, const uint16_t *text, size_t len, bool down) {
    @autoreleasepool {
        if (!nako_unlocked()) return false;
        CGEventRef event = CGEventCreateKeyboardEvent(NULL, code, down);
        if (!event) return false;
        if (text) CGEventKeyboardSetUnicodeString(event, len, text);
        post(event, modifiers);
        return true;
    }
}
