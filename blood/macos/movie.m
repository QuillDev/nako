#import <AVFoundation/AVFoundation.h>
#import <CoreVideo/CoreVideo.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

extern int32_t nako_macos_read(uint64_t key, uint64_t at, uint8_t *dst, size_t count);

// Only this synthetic URL can be resolved. AVFoundation never sees the server or its credentials.
@interface MovieSource : NSObject <AVAssetResourceLoaderDelegate>
@property uint64_t key, size;
@property (nonatomic, copy) NSString *type;
@property (atomic) BOOL closed;
@property (nonatomic, strong) dispatch_queue_t queue;
@end

@implementation MovieSource
- (BOOL)resourceLoader:(AVAssetResourceLoader *)loader shouldWaitForLoadingOfRequestedResource:(AVAssetResourceLoadingRequest *)request {
    if (self.closed || ![request.request.URL.absoluteString isEqual:@"movie://local/clip"]) return NO;
    AVAssetResourceLoadingContentInformationRequest *info = request.contentInformationRequest;
    info.contentType = self.type;
    info.contentLength = self.size;
    info.byteRangeAccessSupported = YES;
    AVAssetResourceLoadingDataRequest *data = request.dataRequest;
    if (!data) { [request finishLoading]; return YES; }
    if (data.requestedOffset < 0 || (uint64_t)data.requestedOffset > self.size || data.currentOffset < 0) return NO;
    uint64_t end = self.size;
    if (!data.requestsAllDataToEndOfResource) end = MIN(end, (uint64_t)data.requestedOffset + data.requestedLength);
    [self serve:request until:end];
    return YES;
}

// Yield after each chunk, so a seek or cancellation can overtake a long read.
- (void)serve:(AVAssetResourceLoadingRequest *)request until:(uint64_t)end {
    dispatch_async(self.queue, ^{
        if (request.cancelled || self.closed) return;
        AVAssetResourceLoadingDataRequest *data = request.dataRequest;
        uint64_t at = data.currentOffset;
        if (at >= end) { [request finishLoading]; return; }
        NSMutableData *part = [NSMutableData dataWithLength:MIN(262144, end - at)];
        BOOL ok = nako_macos_read(self.key, at, part.mutableBytes, part.length);
        if (request.cancelled || self.closed) return;
        if (!ok) {
            [request finishLoadingWithError:[NSError errorWithDomain:NSURLErrorDomain code:NSURLErrorCannotLoadFromNetwork userInfo:nil]];
            return;
        }
        [data respondWithData:part];
        if (at + part.length >= end) [request finishLoading];
        else [self serve:request until:end];
    });
}
@end

// Accessed by the playback worker only. The resource loader runs independently on its serial queue.
static MovieSource *source;
static AVPlayer *player;
static AVPlayerItemVideoOutput *output;
static CVPixelBufferRef picture;
static BOOL playing;
static float speed;

int32_t nako_macos_movie(uint64_t key, uint64_t size, const uint8_t *ending, size_t length) {
    @autoreleasepool {
        source = [MovieSource new];
        source.key = key;
        source.size = size;
        NSString *name = [[NSString alloc] initWithBytes:ending length:length encoding:NSUTF8StringEncoding];
        source.type = [UTType typeWithFilenameExtension:name].identifier;
        AVURLAsset *asset = [AVURLAsset URLAssetWithURL:[NSURL URLWithString:@"movie://local/clip"] options:nil];
        source.queue = dispatch_queue_create("movie", DISPATCH_QUEUE_SERIAL);
        [asset.resourceLoader setDelegate:source queue:source.queue];
        AVPlayerItem *item = [AVPlayerItem playerItemWithAsset:asset];
        item.preferredForwardBufferDuration = 3;
        output = [[AVPlayerItemVideoOutput alloc] initWithPixelBufferAttributes:@{(id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA)}];
        [item addOutput:output];
        player = [AVPlayer playerWithPlayerItem:item];
        player.automaticallyWaitsToMinimizeStalling = NO;
        speed = 1;
        playing = NO;
        return player != nil;
    }
}

static int64_t nanos(CMTime t) {
    return CMTIME_IS_NUMERIC(t) ? CMTimeConvertScale(t, 1000000000, kCMTimeRoundingMethod_Default).value : -1;
}

void nako_macos_order(int32_t code, int64_t value) {
    @autoreleasepool {
        switch (code) {
            case 0:
                source.closed = YES;
                [player pause];
                [player replaceCurrentItemWithPlayerItem:nil];
                player = nil; output = nil; source = nil;
                if (picture) { CVPixelBufferRelease(picture); picture = NULL; }
                break;
            case 1:
                playing = value != 0;
                if (!playing) [player pause];
                else {
                    if (nanos(player.currentItem.duration) > 0 && nanos(player.currentTime) >= nanos(player.currentItem.duration)) [player seekToTime:kCMTimeZero];
                    [player playImmediatelyAtRate:speed];
                }
                break;
            case 2: [player seekToTime:CMTimeMake(value, 1000000000) toleranceBefore:kCMTimeZero toleranceAfter:kCMTimeZero]; break;
            case 3: speed = value / 1000.f; if (playing) player.rate = speed; break;
            case 4: player.volume = value / 1000.f; break;
        }
    }
}

int32_t nako_macos_poll(int64_t *info) {
    @autoreleasepool {
        AVPlayerItem *item = player.currentItem;
        if (!item || item.status == AVPlayerItemStatusFailed || player.status == AVPlayerStatusFailed) return 4;
        if (item.status != AVPlayerItemStatusReadyToPlay) return 0;
        CMTime time = player.currentTime;
        info[0] = MAX(0, nanos(time)); info[1] = nanos(item.duration);
        if (picture) { CVPixelBufferRelease(picture); picture = NULL; }
        if ([output hasNewPixelBufferForItemTime:time]) picture = [output copyPixelBufferForItemTime:time itemTimeForDisplay:NULL];
        if (picture) {
            info[2] = CVPixelBufferGetWidth(picture); info[3] = CVPixelBufferGetHeight(picture);
            if (info[2] > 4096 || info[3] > 4096) return 4;
        }
        if (info[1] > 0 && info[0] >= info[1]) { playing = NO; return 3; }
        if (!playing) return 1;
        if (!player.rate && !item.playbackBufferEmpty) [player playImmediatelyAtRate:speed];
        return player.timeControlStatus == AVPlayerTimeControlStatusPlaying ? 2 : 0;
    }
}

int32_t nako_macos_frame(uint8_t *out, size_t length) {
    if (!picture || CVPixelBufferLockBaseAddress(picture, kCVPixelBufferLock_ReadOnly)) return 0;
    size_t w = CVPixelBufferGetWidth(picture), h = CVPixelBufferGetHeight(picture), stride = CVPixelBufferGetBytesPerRow(picture);
    const uint8_t *data = CVPixelBufferGetBaseAddress(picture);
    BOOL ok = data && stride >= w * 4 && length == w * h * 4;
    if (ok) for (size_t y = 0; y < h; y++) {
        const uint8_t *p = data + y * stride;
        for (size_t x = 0; x < w; x++, p += 4, out += 4) {
            out[0] = p[2]; out[1] = p[1]; out[2] = p[0]; out[3] = 255;
        }
    }
    CVPixelBufferUnlockBaseAddress(picture, kCVPixelBufferLock_ReadOnly);
    return ok;
}
