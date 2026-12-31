#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <spawn.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>
#include <crt_externs.h>

static NSString *const identifier = @"moe.quill.nako.blood";

int64_t nako_macos_info(int32_t resources, uint8_t *out, size_t room) {
    @autoreleasepool {
        NSBundle *app = NSBundle.mainBundle;
        if (![app.bundleIdentifier isEqual:identifier]) return 0;
        NSString *value = resources ? app.resourcePath : app.infoDictionary[@"NakoVersion"];
        NSData *bytes = [value dataUsingEncoding:NSUTF8StringEncoding];
        if (!bytes.length || bytes.length > room) return 0;
        memcpy(out, bytes.bytes, bytes.length);
        return bytes.length;
    }
}

// Release builds require the running app's Apple signing identity as well as the
// updater signature. Local ad hoc builds have no team and change hashes every build.
static BOOL valid(NSURL *app, NSString *version) {
    NSDictionary *info = [NSDictionary dictionaryWithContentsOfURL:[app URLByAppendingPathComponent:@"Contents/Info.plist"]];
    if (![info[@"CFBundleIdentifier"] isEqual:identifier] || ![info[@"NakoVersion"] isEqual:version] ||
        ![info[@"CFBundleExecutable"] isEqual:@"Nako"]) return NO;
    SecCodeRef running = NULL;
    SecStaticCodeRef next = NULL;
    SecRequirementRef requirement = NULL;
    CFDictionaryRef signing = NULL;
    BOOL ok = SecCodeCopySelf(0, &running) == errSecSuccess &&
        SecCodeCopySigningInformation(running, kSecCSSigningInformation, &signing) == errSecSuccess;
    if (ok && CFDictionaryContainsKey(signing, kSecCodeInfoTeamIdentifier)) {
        ok = SecCodeCopyDesignatedRequirement(running, 0, &requirement) == errSecSuccess;
    }
    ok = ok && SecStaticCodeCreateWithPath((__bridge CFURLRef)app, 0, &next) == errSecSuccess &&
        SecStaticCodeCheckValidity(next, kSecCSStrictValidate | kSecCSCheckNestedCode, requirement) == errSecSuccess;
    if (requirement) CFRelease(requirement);
    if (signing) CFRelease(signing);
    if (running) CFRelease(running);
    if (next) CFRelease(next);
    return ok;
}

static BOOL directory(NSURL *url) {
    struct stat st;
    return lstat(url.fileSystemRepresentation, &st) == 0 && S_ISDIR(st.st_mode);
}

// The updater is joined before restart. Keep the old bundle until spawn succeeds.
static NSURL *original, *backup;

int32_t nako_macos_swap(const uint8_t *zip, size_t length, const uint8_t *version, size_t count) {
    @autoreleasepool {
        NSURL *app = NSBundle.mainBundle.bundleURL;
        if (backup || !directory(app) || ![NSBundle.mainBundle.bundleIdentifier isEqual:identifier]) return 0;
        NSString *pattern = [app.URLByDeletingLastPathComponent.path stringByAppendingPathComponent:@".nako.XXXXXXXX"];
        char path[PATH_MAX];
        if (![pattern getFileSystemRepresentation:path maxLength:sizeof(path)] || !mkdtemp(path)) return 0;
        NSURL *work = [NSURL fileURLWithPath:[NSString stringWithUTF8String:path] isDirectory:YES];
        NSURL *archive = [work URLByAppendingPathComponent:@"update.zip"];
        NSURL *next = [work URLByAppendingPathComponent:@"Nako.app"];
        NSData *data = [NSData dataWithBytesNoCopy:(void *)zip length:length freeWhenDone:NO];
        NSTask *task = [NSTask new];
        task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/ditto"];
        task.arguments = @[@"-x", @"-k", archive.path, work.path];
        NSString *build = [[NSString alloc] initWithBytes:version length:count encoding:NSUTF8StringEncoding];
        if ([data writeToURL:archive options:NSDataWritingWithoutOverwriting error:NULL] && [task launchAndReturnError:NULL]) {
            [task waitUntilExit];
            if (!task.terminationStatus && directory(next) && valid(next, build) &&
                renamex_np(app.fileSystemRepresentation, next.fileSystemRepresentation, RENAME_SWAP) == 0) {
                original = app;
                backup = next;
                return 1;
            }
        }
        [NSFileManager.defaultManager removeItemAtURL:work error:NULL];
        return 0;
    }
}

int32_t nako_macos_restart(void) {
    @autoreleasepool {
        if (!backup) return 0;
        NSURL *exe = [original URLByAppendingPathComponent:@"Contents/MacOS/Nako"];
        char *args[] = {(char *)exe.fileSystemRepresentation, NULL};
        pid_t pid;
        BOOL ok = posix_spawn(&pid, args[0], NULL, NULL, args, *_NSGetEnviron()) == 0;
        if (ok || renamex_np(original.fileSystemRepresentation, backup.fileSystemRepresentation, RENAME_SWAP) == 0) {
            [NSFileManager.defaultManager removeItemAtURL:backup.URLByDeletingLastPathComponent error:NULL];
        }
        return ok;
    }
}
